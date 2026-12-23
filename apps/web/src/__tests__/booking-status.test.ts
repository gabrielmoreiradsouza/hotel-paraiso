import { ArtaxApiError } from '@hotel-paraiso/artax-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getBooking = vi.hoisted(() => vi.fn());
vi.mock('../lib/artax', () => ({ getArtaxClient: () => ({ getBooking }) }));
vi.mock('../lib/attribution-store', () => ({
  listAttributions: async () => ({ '7': { booking_id: '7' } }),
}));

import {
  BookingIdsSchema,
  CANAL_PLATAFORMA,
  canalDaReserva,
  fetchBookingSituations,
} from '../lib/booking-status';

beforeEach(() => {
  getBooking.mockReset();
});

describe('BookingIdsSchema', () => {
  it('aceita lista, remove repetidos e recusa vazio, lixo e mais de 20', () => {
    expect(BookingIdsSchema.parse('3217371,3211040,3217371')).toEqual([3217371, 3211040]);
    const vinte = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(BookingIdsSchema.safeParse(vinte.join(',')).success).toBe(true);
    expect(BookingIdsSchema.safeParse([...vinte, 21].join(',')).success).toBe(false);
    for (const ruim of [null, '', '0', '1,', 'abc', '1/../2', '-1']) {
      expect(BookingIdsSchema.safeParse(ruim).success).toBe(false);
    }
  });
});

describe('canalDaReserva', () => {
  it('reconhece a plataforma pelo provider ou pela origem gravada', () => {
    expect(canalDaReserva('API Artaxnet', false)).toBe(CANAL_PLATAFORMA);
    expect(canalDaReserva('?', true)).toBe(CANAL_PLATAFORMA);
    expect(canalDaReserva('Site', false)).toBe('Site (motor Artax)');
    expect(canalDaReserva('Whatsapp', false)).toBe('Whatsapp');
  });
});

describe('fetchBookingSituations', () => {
  it('traduz situação, entrada e canal, sem dados do hóspede', async () => {
    getBooking.mockResolvedValue({
      status: 5,
      checkin: '2026-11-18',
      provider: 'API Artaxnet',
      holder_guest: { name: 'Fulano' },
    });
    expect(await fetchBookingSituations([3214728])).toEqual({
      '3214728': { status: 'cancelada', checkin: '2026-11-18', canal: CANAL_PLATAFORMA },
    });
  });

  it('id inexistente fica fora do objeto', async () => {
    getBooking.mockRejectedValue(new ArtaxApiError(404, 'não existe'));
    expect(await fetchBookingSituations([1])).toEqual({});
  });

  it('outra falha é propagada, não vira "não existe"', async () => {
    getBooking.mockRejectedValue(new ArtaxApiError(503, 'fora'));
    await expect(fetchBookingSituations([1])).rejects.toThrow('fora');
  });
});
