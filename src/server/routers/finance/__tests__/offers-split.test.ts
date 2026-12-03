import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Types } from 'mongoose';
import { offersRouter } from '../offers';
import { Offer } from '../../../models/Offer';
import { FinancialConfig } from '../../../models/FinancialConfig';
import { Invoice } from '../../../models/Invoice';
import { TrackedLeague } from '../../../models/TrackedLeague';
import { Discount } from '../../../models/Discount';
import { connectMongo, disconnectMongo } from '../../../db/mongo';
import { getMysqlPool } from '../../../db/mysql';

vi.mock('../../../db/mysql');
vi.mocked(getMysqlPool).mockReturnValue({
  query: vi.fn(async (sql: string) => (sql.includes('gamedays_season')
    ? [[{ name: '2027' }]]
    : [[{ id: 16, name: 'Oberliga Ost' }, { id: 17, name: 'U16 Sachsen' }]])),
} as any);

const admin = offersRouter.createCaller({ user: { userId: '1', email: 't@t', role: 'admin' } } as any);
const contactId = new Types.ObjectId();

const offerLines = [
  { label: 'Oberliga Ost', detail: 'bis zu 20 Spieltage', amount: 900, kind: 'league' as const, leagueId: 16 },
  { label: 'U16 Sachsen', amount: 144, kind: 'league' as const, leagueId: 17 },
  { label: '15 % Rabatt', detail: 'auf 144,00 €', amount: -21.6, kind: 'discount' as const },
];

const sentOffer = (extra: any = {}) => Offer.create({
  associationId: 'a',
  seasonId: 7,
  leagueIds: [16, 17],
  contactId,
  status: 'sent',
  sentAt: new Date('2026-10-05T16:17:00Z'),
  ...extra,
});

const config = (offer: { _id: unknown }, leagueId: number, extra: any = {}) => ({
  leagueId,
  seasonId: 7,
  costModel: 'SEASON' as const,
  baseRateOverride: 50,
  expectedTeamsCount: 1,
  expectedGamedaysCount: 0,
  expectedTeamsPerGameday: 0,
  offerId: offer._id,
  ...extra,
});

describe('offers split (partial acceptance)', () => {
  beforeAll(async () => {
    await connectMongo();
    await Offer.init();
  });
  afterAll(disconnectMongo);
  afterEach(() => Promise.all([
    Offer.deleteMany({}),
    FinancialConfig.deleteMany({}),
    Invoice.deleteMany({}),
    TrackedLeague.deleteMany({}),
    Discount.deleteMany({}),
  ]));

  it('keeps the accepted lines and moves the rest into a sent suboffer', async () => {
    const offer = await sentOffer({ lines: offerLines });
    await FinancialConfig.create([
      config(offer, 16, { expectedTeamsCount: 18 }),
      config(offer, 17),
    ]);

    const res = await admin.split({ id: offer.id, acceptedLineIndexes: [0] });

    expect(res.offer.status).toBe('accepted');
    expect(res.offer.acceptedAt).toBeTruthy();
    expect(res.offer.lines).toEqual([offerLines[0]]);
    expect(res.offer.leagueIds).toEqual([16]);
    expect(res.offer.offerNumber).toBe(offer.offerNumber);

    expect(res.suboffer.status).toBe('sent');
    expect(new Date(res.suboffer.sentAt as any).toISOString()).toBe('2026-10-05T16:17:00.000Z');
    expect(res.suboffer.lines).toEqual([offerLines[1], offerLines[2]]);
    expect(res.suboffer.leagueIds).toEqual([17]);
    expect(res.suboffer.splitFromOfferId).toBe(offer.id);
    expect(res.suboffer.offerNumber).toBeUndefined();
    expect(res.suboffer.driveMetadata).toBeUndefined();
  });

  it('moves the leagues\' FinancialConfigs onto the suboffer', async () => {
    const offer = await sentOffer({ lines: offerLines });
    await FinancialConfig.create([
      config(offer, 16, { expectedTeamsCount: 18 }),
      config(offer, 17, { expectedTeamsCount: 2 }),
    ]);

    const res = await admin.split({ id: offer.id, acceptedLineIndexes: [0] });

    const keptConfig = await FinancialConfig.findOne({ offerId: offer._id, leagueId: 16 }).lean();
    const movedConfig = await FinancialConfig.findOne({ offerId: res.suboffer._id, leagueId: 17 }).lean();
    expect(keptConfig?.expectedTeamsCount).toBe(18);
    expect(movedConfig?.expectedTeamsCount).toBe(2);
    expect(await FinancialConfig.exists({ offerId: offer._id, leagueId: 17 })).toBeNull();
    expect(await FinancialConfig.exists({ offerId: res.suboffer._id, leagueId: 16 })).toBeNull();
  });

  it('carries invoice discounts along with a moved config', async () => {
    const offer = await sentOffer({ lines: offerLines });
    const [, movedConfig] = await FinancialConfig.create([
      config(offer, 16),
      config(offer, 17),
    ]);
    await Discount.create({ configId: movedConfig._id, type: 'PERCENT', value: 10, description: 'Test' });

    const res = await admin.split({ id: offer.id, acceptedLineIndexes: [0] });

    const newConfig = await FinancialConfig.findOne({ offerId: res.suboffer._id, leagueId: 17 }).lean();
    const movedDiscount = await Discount.findOne({ configId: newConfig!._id }).lean();
    expect(movedDiscount?.value).toBe(10);
    expect(await Discount.exists({ configId: movedConfig._id })).toBeNull();
  });

  it('materialises config-derived lines when the offer has no stored lines', async () => {
    const offer = await sentOffer({ lines: undefined });
    await FinancialConfig.create([
      config(offer, 16, { expectedTeamsCount: 18 }),
      config(offer, 17),
    ]);

    // The dialog sends indexes into the lines `get` showed, so derive the index the
    // same way the client does instead of assuming Mongo returns configs in
    // insertion order.
    const got = await admin.get({ id: offer.id });
    const acceptedIndex = got.effectiveLines.findIndex((line) => line.leagueId === 16);
    expect(acceptedIndex).toBeGreaterThanOrEqual(0);

    const res = await admin.split({ id: offer.id, acceptedLineIndexes: [acceptedIndex] });

    expect(res.offer.lines).toEqual([
      { label: 'Oberliga Ost', detail: '18 Teams', amount: 900, kind: 'league', leagueId: 16 },
    ]);
    expect(res.suboffer.lines).toEqual([
      { label: 'U16 Sachsen', detail: '1 Teams', amount: 50, kind: 'league', leagueId: 17 },
    ]);
    expect(res.offer.leagueIds).toEqual([16]);
    expect(res.suboffer.leagueIds).toEqual([17]);
  });

  it('re-points tracked leagues of moved leagues at the suboffer', async () => {
    const offer = await sentOffer({ lines: offerLines });
    const acceptedLead = await TrackedLeague.create({
      associationId: 'a', name: 'Oberliga Ost', year: 2027, leaguesphereLeagueId: 16, linkedOfferId: offer._id,
    });
    const movedLead = await TrackedLeague.create({
      associationId: 'a', name: 'U16 Sachsen', year: 2027, leaguesphereLeagueId: 17, linkedOfferId: offer._id,
    });

    const res = await admin.split({ id: offer.id, acceptedLineIndexes: [0] });

    expect((await TrackedLeague.findById(acceptedLead._id).lean())!.linkedOfferId!.toString()).toBe(offer.id);
    expect((await TrackedLeague.findById(movedLead._id).lean())!.linkedOfferId!.toString()).toBe(res.suboffer._id);
  });

  it('rejects an empty, duplicate, out-of-range or complete selection', async () => {
    const offer = await sentOffer({ lines: offerLines });
    await expect(admin.split({ id: offer.id, acceptedLineIndexes: [] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.split({ id: offer.id, acceptedLineIndexes: [0, 0] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.split({ id: offer.id, acceptedLineIndexes: [3] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.split({ id: offer.id, acceptedLineIndexes: [0, 1, 2] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    // Nothing was split or accepted.
    expect((await Offer.findById(offer._id).lean())!.status).toBe('sent');
    expect(await Offer.countDocuments()).toBe(1);
  });

  it('rejects splitting one league across both sides', async () => {
    const offer = await sentOffer({ lines: [
      { label: 'Oberliga Ost', amount: 900, kind: 'league', leagueId: 16 },
      { label: 'Oberliga Ost Zusatz', amount: 100, kind: 'fee', leagueId: 16 },
      { label: 'U16 Sachsen', amount: 144, kind: 'league', leagueId: 17 },
    ] });

    await expect(admin.split({ id: offer.id, acceptedLineIndexes: [0] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects offers that are not sent and offers that already have an invoice', async () => {
    const draft = await sentOffer({ status: 'draft', lines: offerLines });
    await expect(admin.split({ id: draft.id, acceptedLineIndexes: [0] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const invoiced = await sentOffer({ lines: offerLines });
    await Invoice.create({
      offerId: invoiced._id,
      associationId: 'a',
      contactId,
      customerNumber: 1,
      seasonId: 7,
      invoiceNumber: 'TEST-1',
      invoiceDate: new Date(),
      servicePeriod: '2027',
      dueDate: new Date(),
      status: 'draft',
    });
    await expect(admin.split({ id: invoiced.id, acceptedLineIndexes: [0] }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('is admin-only', async () => {
    const offer = await sentOffer({ lines: offerLines });
    const user = offersRouter.createCaller({ user: { userId: '2', email: 'u@u', role: 'user' } } as any);
    await expect(user.split({ id: offer.id, acceptedLineIndexes: [0] }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
