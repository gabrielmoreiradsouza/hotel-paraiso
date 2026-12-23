import { ArtaxApiError, BookingStatus } from '@hotel-paraiso/artax-client';
import { z } from 'zod';
import { getArtaxClient } from './artax';
import { listAttributions } from './attribution-store';

/**
 * Canal e situação de uma reserva da Artax, no vocabulário dos relatórios (ADR-0012).
 */

export const CANAL_PLATAFORMA = 'Plataforma (hotelparaiso.moreirads.cloud)';
export const CANAL_MOTOR_ARTAX = 'Site (motor Artax)';
const PROVIDER_PLATAFORMA = 'API Artaxnet';

/**
 * A plataforma cria reservas pela API (provider "API Artaxnet") e grava a origem no Redis
 * (attr:{id}) — qualquer um dos dois basta, porque a origem pode faltar (localStorage
 * bloqueado, Redis fora). "Site" é o motor da própria Artax.
 */
export function canalDaReserva(provider: string, temOrigemGravada: boolean): string {
  if (temOrigemGravada || provider === PROVIDER_PLATAFORMA) return CANAL_PLATAFORMA;
  return provider === 'Site' ? CANAL_MOTOR_ARTAX : provider;
}

/** `checkin` da Artax já é data local do hotel: só corta a hora, sem converter fuso. */
export function dataDeEntrada(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
}

const SITUACAO: Record<number, string> = {
  [BookingStatus.PRE_BOOKING]: 'pre_reserva',
  [BookingStatus.CONFIRMED]: 'ativa',
  [BookingStatus.CHECKED_IN]: 'hospedado',
  [BookingStatus.CHECKED_OUT]: 'finalizada',
  [BookingStatus.CANCELLED]: 'cancelada',
  [BookingStatus.NO_SHOW]: 'no_show',
};

/** Teto por chamada — cada id custa uma requisição à Artax (DR-001). */
export const MAX_STATUS_IDS = 20;

export const BookingIdsSchema = z
  .string()
  .regex(/^\d{1,12}(,\d{1,12})*$/)
  .transform((v) => [...new Set(v.split(',').map(Number))])
  .refine((ids) => ids.length <= MAX_STATUS_IDS && ids.every((id) => id > 0));

const DetailSchema = z.object({
  status: z.number(),
  checkin: z.string().nullish(),
  provider: z.string().nullish(),
});

export interface BookingSituation {
  status: string;
  checkin: string | null;
  canal: string;
}

/** Espaço entre chamadas à Artax: ≤40 req/min, o resto da cota fica pro site. */
export const ARTAX_CALL_SPACING_MS = 1500;

/**
 * Situação atual de cada reserva, direto da Artax. Id inexistente fica fora do objeto.
 * Qualquer outra falha é propagada: quem chama não pode confundir "Artax fora" com
 * "reserva não existe".
 */
export async function fetchBookingSituations(
  ids: number[]
): Promise<Record<string, BookingSituation>> {
  const attrs = await listAttributions(ids.map(String));
  const result: Record<string, BookingSituation> = {};
  for (const [i, id] of ids.entries()) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, ARTAX_CALL_SPACING_MS));
    let raw: unknown;
    try {
      raw = await getArtaxClient().getBooking(id);
    } catch (err) {
      if (err instanceof ArtaxApiError && err.status === 404) {
        console.warn(`[booking-status] reserva ${id} não existe na Artax`);
        continue;
      }
      throw err;
    }
    const detail = DetailSchema.parse(raw);
    result[String(id)] = {
      status: SITUACAO[detail.status] ?? `desconhecida_${detail.status}`,
      checkin: dataDeEntrada(detail.checkin),
      canal: canalDaReserva(detail.provider || '?', Boolean(attrs[String(id)])),
    };
  }
  return result;
}
