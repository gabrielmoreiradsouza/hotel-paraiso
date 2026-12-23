import { BookingStatus } from '@hotel-paraiso/artax-client';
import { extractWhatsAppCodes } from '@hotel-paraiso/tracking';
import { getArtaxClient } from './artax';
import {
  EvolutionError,
  chatHasMessageBefore,
  fetchMessagesSince,
  isInstanceConnected,
  isEvolutionConfigured,
} from './evolution-messages';
import { listAttributions } from './attribution-store';
import {
  ARTAX_CALL_SPACING_MS,
  CANAL_MOTOR_ARTAX,
  CANAL_PLATAFORMA,
  canalDaReserva,
  dataDeEntrada,
  fetchBookingSituations,
  type BookingSituation,
} from './booking-status';
import { withRedis } from './redis';
import {
  PROBABLE_WINDOW_MS,
  analyzeFunnel,
  codeInMessage,
  summarizeChats,
  type FunnelBooking,
  type FunnelResult,
} from './whatsapp-funnel';
import { getWhatsAppClicks, isTestClick, listWhatsAppClicksSince } from './whatsapp-leads';

/**
 * Relatório do funil do WhatsApp do site (ADR-0012).
 *
 * Junta três fontes: cliques com código (Redis), histórico da instância HRP (Evolution) e
 * reservas da Artax. Nada disso é persistido aqui além do cache de 30 min do resultado,
 * que só leva os 4 últimos dígitos do telefone.
 *
 * Cota da Artax (DR-001): listagem da mais nova para a mais antiga, parando no início do
 * período; detalhe (valor) só das reservas que casaram com uma conversa.
 */

/**
 * Páginas da listagem da Artax (20 reservas cada) lidas por relatório. O hotel cria ~23
 * reservas por dia (~1,15 página/dia): 8 páginas fixas cobriam só ~7 dias e um relatório de
 * 14 dias perdia a metade mais antiga (e com ela reservas vindas do WhatsApp). Margem de ~20%;
 * se não bastar, `completo.artax` sai false.
 */
/**
 * Período máximo síncrono: 21 dias ≈ 33 páginas + detalhes, espaçados, cabem nos 100 s
 * que o Cloudflare espera pela rota.
 */
export const MAX_REPORT_DAYS = 21;

export function artaxPagesFor(days: number): number {
  return Math.ceil(Math.min(days, MAX_REPORT_DAYS) * 1.4) + 3;
}
/** Teto de chamadas de detalhe (valor) por relatório — DR-001. */
const MAX_DETAILS = 25;
const MAX_KNOWN_CHAT_CHECKS = 40;
const CACHE_TTL_SECONDS = 30 * 60;

export interface CanalRow {
  reservas: number;
  /** Só para plataforma e motor Artax — os demais canais não pagam chamada de detalhe. */
  valor: number | null;
}

export interface WhatsAppReport extends FunnelResult {
  periodo: { de: string; ate: string; dias: number };
  /** Todas as reservas da Artax criadas no período (não canceladas), por canal. */
  reservas_por_canal: Record<string, CanalRow>;
  /**
   * Reservas da plataforma por variante do A/B (origem gravada). Sem origem gravada cai em
   * `sem_variante` — o GA4 (transaction_id) desempata.
   */
  reservas_plataforma_por_variante: Record<string, CanalRow & { booking_ids: number[] }>;
  completo: { evolution: boolean; artax: boolean; valores: boolean };
  gerado_em: string;
}

/** "2026-10-21 17:47:54" da Artax está no horário de Brasília. */
function parseArtaxDate(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  return Date.parse(`${value.replace(' ', 'T')}-03:00`);
}

function phonesOf(booking: Record<string, unknown>): string[] {
  // Formato interno de `phones` não é documentado: pega qualquer sequência longa de dígitos.
  const raw = JSON.stringify([booking['holder_guest'], booking['guests']]);
  return [...raw.matchAll(/\+?\d[\d\s().-]{8,}\d/g)]
    .map((m) => m[0].replace(/\D/g, ''))
    .filter((d) => d.length >= 10);
}

async function scanArtaxBookings(
  sinceMs: number,
  maxPages: number
): Promise<{ bookings: FunnelBooking[]; complete: boolean }> {
  const client = getArtaxClient();
  const bookings: FunnelBooking[] = [];

  for (let page = 1; page <= maxPages; page++) {
    // Espaço entre páginas: o relatório usa no máximo ~40 req/min e deixa o resto da cota
    // da DR-001 para disponibilidade e reservas do site.
    if (page > 1) await new Promise((resolve) => setTimeout(resolve, ARTAX_CALL_SPACING_MS));
    const data = await client.listBookingsRaw({ page });
    const rows = (data.bookings ?? []) as Array<Record<string, unknown>>;
    if (rows.length === 0) return { bookings, complete: true };

    let reachedOlder = false;
    for (const row of rows) {
      const createdAt = parseArtaxDate(row['created']);
      if (!Number.isFinite(createdAt)) continue;
      if (createdAt < sinceMs) {
        reachedOlder = true;
        continue;
      }
      if (row['status'] === BookingStatus.CANCELLED) continue;
      bookings.push({
        booking_id: Number(row['booking_id']),
        createdAt,
        phones: phonesOf(row),
        codes: extractWhatsAppCodes(typeof row['comment'] === 'string' ? row['comment'] : ''),
        value: null,
        checkin: dataDeEntrada(row['checkin']),
        // Provider cru; vira canal em `generate`, quando a origem gravada é conhecida.
        canal: typeof row['provider'] === 'string' && row['provider'] ? row['provider'] : '?',
      });
    }

    const totalPages = (data as { total_pages?: number }).total_pages;
    if (reachedOlder || (totalPages !== undefined && page >= totalPages)) {
      return { bookings, complete: true };
    }
  }
  return { bookings, complete: false };
}

async function bookingValue(bookingId: number): Promise<number | null> {
  try {
    const detail = (await getArtaxClient().getBooking(bookingId)) as {
      total_reservation?: unknown;
    };
    const total = Number(detail.total_reservation);
    return Number.isFinite(total) ? total : null;
  } catch (err) {
    console.error(`[whatsapp-report] detalhe da reserva ${bookingId} falhou:`, err);
    return null;
  }
}

const inflight = new Map<number, Promise<WhatsAppReport>>();
let lane: Promise<unknown> = Promise.resolve();

/**
 * Mesma chamada para o mesmo período reaproveita a geração em curso; períodos diferentes
 * entram numa fila única. Duas gerações em paralelo dobrariam a leitura da Artax (DR-001).
 */
export function buildWhatsAppReport(days: number): Promise<WhatsAppReport> {
  const running = inflight.get(days);
  if (running) return running;
  const job = lane.then(() => generate(days)).finally(() => inflight.delete(days));
  // O erro já chega a quem pediu; aqui só impede que a fila trave.
  lane = job.catch((err: unknown) => {
    console.error('[whatsapp-report] geração falhou:', err);
  });
  inflight.set(days, job);
  return job;
}

/**
 * Consulta de situação por id, na mesma fila do relatório: as duas leituras em paralelo
 * somariam ~80 req/min pedidas à Artax (DR-001).
 */
export function buildBookingStatus(ids: number[]): Promise<Record<string, BookingSituation>> {
  const job = lane.then(() => fetchBookingSituations(ids));
  lane = job.catch((err: unknown) => {
    console.error('[booking-status] consulta falhou:', err);
  });
  return job;
}

async function generate(days: number): Promise<WhatsAppReport> {
  const cacheKey = `wa:report:v7:${days}`;
  const cached = await withRedis(async (redis) => redis.get(cacheKey), null as string | null);
  if (cached) {
    try {
      return JSON.parse(cached) as WhatsAppReport;
    } catch (err) {
      console.warn('[whatsapp-report] cache ilegível, recalculando:', err);
    }
  }

  if (!isEvolutionConfigured) throw new EvolutionError('EVOLUTION_API_KEY ausente');

  const now = Date.now();
  const sinceMs = now - days * 86_400_000;

  const [allClicks, evo, connected, artax] = await Promise.all([
    listWhatsAppClicksSince(sinceMs),
    fetchMessagesSince(sinceMs),
    isInstanceConnected(),
    scanArtaxBookings(sinceMs, artaxPagesFor(days)),
  ]);
  const clicks = allClicks.filter((c) => !isTestClick(c));

  // Códigos citados podem ser de cliques anteriores ao período.
  const citedCodes = [
    ...new Set(
      evo.messages
        .filter((m) => !m.fromMe)
        .map((m) => codeInMessage(m.text))
        .filter((c): c is string => c !== null)
    ),
  ];
  const allClicksByCode = await getWhatsAppClicks(citedCodes);

  // Clique de teste sai junto com a conversa que o citou: só tirar o código faria o chat
  // reaparecer como "provável site".
  const testCodes = new Set(
    Object.values(allClicksByCode)
      .filter(isTestClick)
      .map((c) => c.code)
  );
  const testChats = new Set(
    evo.messages
      .filter((m) => !m.fromMe && testCodes.has(codeInMessage(m.text) ?? ''))
      .map((m) => m.chat)
  );
  const messages = evo.messages.filter((m) => !testChats.has(m.chat));
  const clicksByCode = Object.fromEntries(
    Object.entries(allClicksByCode).filter(([code]) => !testCodes.has(code))
  );

  // "Número novo": só checa os chats que poderiam virar "provável site".
  const clickTimes = clicks.map((c) => Date.parse(c.at));
  const candidates = summarizeChats(messages).filter(
    (c) =>
      !c.code &&
      clickTimes.some((t) => {
        const delta = c.firstInbound.at - t;
        return delta >= 0 && delta <= PROBABLE_WINDOW_MS;
      })
  );
  const knownChats = new Set<string>();
  for (const chat of candidates.slice(0, MAX_KNOWN_CHAT_CHECKS)) {
    try {
      if (await chatHasMessageBefore(chat.chat, sinceMs)) knownChats.add(chat.chat);
    } catch (err) {
      // Na dúvida, não conta como site: melhor subestimar que inflar o funil.
      console.error('[whatsapp-report] histórico do chat indisponível:', err);
      knownChats.add(chat.chat);
    }
  }
  for (const chat of candidates.slice(MAX_KNOWN_CHAT_CHECKS)) knownChats.add(chat.chat);

  const input = { clicks, clicksByCode, messages, knownChats };
  // Canal antes do casamento: reserva feita pela plataforma não pode virar reserva do WhatsApp.
  const attrs = await listAttributions(artax.bookings.map((b) => String(b.booking_id)));
  const scanned = artax.bookings.map((b) => ({
    ...b,
    canal: canalDaReserva(b.canal, Boolean(attrs[String(b.booking_id)])),
  }));
  const firstPass = analyzeFunnel({ ...input, bookings: scanned });

  // Valor só das reservas que casaram — poupa a cota da Artax.
  const matchedIds = firstPass.conversas
    .map((c) => c.booking_id)
    .filter((id): id is number => id !== null);

  const comValor = (b: FunnelBooking) =>
    b.canal === CANAL_PLATAFORMA || b.canal === CANAL_MOTOR_ARTAX;

  const detailIds = [
    ...new Set([...matchedIds, ...scanned.filter(comValor).map((b) => b.booking_id)]),
  ];
  const values = new Map<number, number | null>();
  for (const [i, id] of detailIds.slice(0, MAX_DETAILS).entries()) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, ARTAX_CALL_SPACING_MS));
    values.set(id, await bookingValue(id));
  }
  const bookings = scanned.map((b) => ({ ...b, value: values.get(b.booking_id) ?? null }));

  const reservas_por_canal: Record<string, CanalRow> = {};
  for (const b of bookings) {
    const row = (reservas_por_canal[b.canal] ??= { reservas: 0, valor: comValor(b) ? 0 : null });
    row.reservas++;
    if (row.valor !== null) row.valor += b.value ?? 0;
  }

  const reservas_plataforma_por_variante: WhatsAppReport['reservas_plataforma_por_variante'] = {};
  for (const b of bookings) {
    if (b.canal !== CANAL_PLATAFORMA) continue;
    const variant = attrs[String(b.booking_id)]?.ab_variant ?? 'sem_variante';
    const row = (reservas_plataforma_por_variante[variant] ??= {
      reservas: 0,
      valor: 0,
      booking_ids: [],
    });
    row.reservas++;
    row.valor = (row.valor ?? 0) + (b.value ?? 0);
    row.booking_ids.push(b.booking_id);
  }

  const result = analyzeFunnel({ ...input, bookings });
  const report: WhatsAppReport = {
    periodo: { de: new Date(sinceMs).toISOString(), ate: new Date(now).toISOString(), dias: days },
    ...result,
    reservas_por_canal,
    reservas_plataforma_por_variante,
    completo: {
      // Instância desconectada = mensagens recentes faltando, mesmo com a leitura completa.
      evolution: evo.complete && connected,
      artax: artax.complete,
      valores: detailIds.length <= MAX_DETAILS,
    },
    gerado_em: new Date(now).toISOString(),
  };

  await withRedis(async (redis) => {
    await redis.set(cacheKey, JSON.stringify(report), 'EX', CACHE_TTL_SECONDS);
  }, undefined);

  return report;
}
