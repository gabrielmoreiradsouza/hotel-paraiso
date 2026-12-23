import { NextResponse } from 'next/server';
import { hasReportReadToken, isAdminAuthed } from '@/lib/admin-session';
import { isArtaxConfigured } from '@/lib/artax';
import { BookingIdsSchema, MAX_STATUS_IDS } from '@/lib/booking-status';
import { buildBookingStatus } from '@/lib/whatsapp-report';

/**
 * Situação de reservas da Artax por id (ADR-0012): `?ids=3217371,3211040`, máximo 20.
 * Só leitura. Aceita sessão de admin ou o token só de leitura do relatório.
 */
export async function GET(request: Request) {
  if (!hasReportReadToken(request) && !(await isAdminAuthed())) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isArtaxConfigured) {
    return NextResponse.json({ error: 'Artax not configured' }, { status: 503 });
  }

  const ids = BookingIdsSchema.safeParse(new URL(request.url).searchParams.get('ids'));
  if (!ids.success) {
    return NextResponse.json(
      { error: `ids deve ter de 1 a ${MAX_STATUS_IDS} números separados por vírgula` },
      { status: 400 }
    );
  }

  try {
    return NextResponse.json(
      { reservas: await buildBookingStatus(ids.data) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[booking-status] falhou:', error);
    return NextResponse.json({ error: 'Erro ao consultar reservas' }, { status: 502 });
  }
}
