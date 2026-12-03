import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { Types } from 'mongoose';
import { router, protectedProcedure, adminProcedure } from '../../trpc';
import { UpdateOfferSchema, OfferLetterSchema, OfferLineSchema } from '../../../../shared/schemas/offer';
import { UpdateFinancialConfigSchema } from '../../../../shared/schemas/financialConfig';
import { Offer } from '../../models/Offer';
import { FinancialConfig } from '../../models/FinancialConfig';
import { Contact } from '../../models/Contact';
import { Discount } from '../../models/Discount';
import { Invoice } from '../../models/Invoice';
import { TrackedLeague } from '../../models/TrackedLeague';
import { getMysqlPool } from '../../db/mysql';
import { supportsTransactions } from '../../db/mongo';
import { extractContactInfo } from '../../../../shared/lib/extraction';
import { computeConfigPrices } from '../../lib/configPricing';
import {
  offerLinesTotal,
  linesFromConfigs,
  leaguePricesFromLines,
  validateOfferLines,
  type OfferLine,
} from '../../../../shared/lib/offerLines';
import { generateOfferNumber } from '../../lib/offerNumbering';
import { fetchLeaguesMap } from '../../lib/leagueNames';
import { buildOfferPdfData } from '../../lib/offerPdfData';
import { PdfService } from '../../services/PdfService';

const normalizeOffer = (doc: any) => {
  const obj = doc.toObject?.() || doc;
  
  // Handle potentially populated fields
  const normalizeId = (val: any) => {
    if (!val) return val;
    if (typeof val === 'object' && val._id) return val._id.toString();
    return val.toString();
  };

  return {
    ...obj,
    _id: obj._id?.toString(),
    associationId: normalizeId(obj.associationId),
    contactId: normalizeId(obj.contactId),
    splitFromOfferId: normalizeId(obj.splitFromOfferId),
  };
};

const normalizeConfig = (doc: any) => ({
  ...(doc.toObject?.() || doc),
  _id: doc._id?.toString(),
  offerId: doc.offerId?.toString?.() || doc.offerId,
});

const normalizeContact = (doc: any) => ({
  ...doc,
  _id: doc._id?.toString(),
});

const loadDraft = async (id: string) => {
  const offer = await Offer.findById(id);
  if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });
  if (offer.status !== 'draft') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only draft offers can be edited.' });
  }
  return offer;
};
const DAY_MS = 24 * 60 * 60 * 1000;

export const offersRouter = router({
  list: protectedProcedure
    .input(
      z.object({
        status: z.enum(['draft', 'sending', 'sent', 'accepted', 'rejected']).optional(),
        associationId: z.number().optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      const query: any = {};
      if (input?.status) query.status = input.status;
      if (input?.associationId) query.associationId = input.associationId;

      const offers = await Offer.find(query)
        .populate('contactId', 'name address')
        .sort({ createdAt: -1 })
        .lean();

      // Compute each offer's pricing from its FinancialConfigs. The Offer document
      // itself carries no price; pricing lives in FinancialConfig records.
      const offerIds = offers.map((o: any) => o._id);
      const configs = await FinancialConfig.find({ offerId: { $in: offerIds } }).lean();

      const totalByOfferId: Record<string, number> = {};
      const leaguePricesByOfferId: Record<string, Array<{ leagueId: number; finalPrice: number }>> = {};
      for (const config of configs as any[]) {
        const { finalPrice } = computeConfigPrices(config);
        const key = config.offerId?.toString?.() || config.offerId;
        totalByOfferId[key] = (totalByOfferId[key] || 0) + finalPrice;
        (leaguePricesByOfferId[key] ||= []).push({ leagueId: config.leagueId, finalPrice });
      }

      return offers.map((offer: any) => {
        const hasLines = !!offer.lines?.length;
        return {
          ...normalizeOffer(offer),
          totalPrice: hasLines ? offerLinesTotal(offer.lines) : (totalByOfferId[offer._id?.toString()] || 0),
          // Once an offer has lines they are authoritative for pricing, so the dashboard's
          // per-league breakdown must be derived from them too (not the stale configs) —
          // otherwise it would keep showing config-based numbers after a lines edit.
          leaguePrices: hasLines ? leaguePricesFromLines(offer.lines) : (leaguePricesByOfferId[offer._id?.toString()] || []),
        };
      });
    }),

  get: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      const offer = await Offer.findById(input.id)
        .populate('contactId')
        .lean();

      if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });

      // Get all configs for this offer. Sort by _id so the config-derived line order
      // is deterministic: the split dialog sends indexes into these very lines, and
      // `split` rebuilds them with the same order.
      const configs = await FinancialConfig.find({ offerId: input.id }).sort({ _id: 1 }).lean();

      // Fetch league data from MySQL to get league names
      const leaguesMap = await fetchLeaguesMap();

      const pricedConfigs = configs.map((config) => computeConfigPrices(config, leaguesMap[config.leagueId] || 'Unknown League'));

      const storedLines = (offer as any).lines;
      const hasLines = !!storedLines?.length;
      // The offer's lines as the UI should show/edit them: the stored lines once the offer
      // has any, otherwise the same config-derived lines the PDF falls back to (buildOfferPdfData)
      // — so a pre-lines offer shows its real prices instead of an empty table. This only
      // changes what's displayed/edited; totalPrice (below) still prices stored-line-less
      // offers from configs, unchanged.
      const effectiveLines = hasLines ? storedLines : linesFromConfigs(pricedConfigs, leaguesMap);

      return {
        offer: normalizeOffer(offer),
        contact: (offer as any).contactId,
        configs: pricedConfigs,
        effectiveLines,
        totalPrice: hasLines
          ? offerLinesTotal(storedLines)
          : pricedConfigs.reduce((s, c) => s + c.finalPrice, 0),
      };
    }),

  extractContact: protectedProcedure
    .input(z.object({ text: z.string() }))
    .mutation(async ({ input }) => {
      const result = extractContactInfo(input.text);

      // Simple duplicate detection (simulated)
      const duplicates = {
        type: 'none' as const,
        associationMatches: [] as any[],
        contactMatches: [] as any[]
      };

      return {
        data: {
          organizationName: result.organizationName || 'Extracted Organization',
          contactName: result.contactName || 'Extracted Contact',
          email: result.email || '',
          phone: result.phone || '',
          street: result.street || '',
          city: result.city || '',
          postalCode: result.postalCode || '',
          country: result.country || 'Germany'
        },
        duplicates
      };
    }),

  create: protectedProcedure
    .input(z.object({
      associationId: z.string().min(1),
      contactId: z.string().min(1),
      seasonId: z.number().int().positive(),
      leagueIds: z.array(z.number().int().positive()).min(1),
      costModel: z.enum(['flatFee', 'perGameDay']),
      baseRateOverride: z.number().positive().nullable().optional(),
      expectedTeamsCount: z.number().int().min(0),
    }))
    .mutation(async ({ input }) => {
      const session = supportsTransactions() ? await Offer.startSession() : null;
      if (session) await session.startTransaction();

      try {
        // Map costModel
        const costModel = input.costModel === 'flatFee' ? 'SEASON' : 'GAMEDAY';

        // Create offer
        const [offer] = await Offer.create(
          [{
            status: 'draft',
            associationId: input.associationId,
            seasonId: input.seasonId,
            leagueIds: input.leagueIds,
            contactId: new Types.ObjectId(input.contactId),
          }],
          session ? { session } : {}
        );

        // Create FinancialConfig for each league
        const configs = await FinancialConfig.insertMany(
          input.leagueIds.map((leagueId) => ({
            leagueId,
            seasonId: input.seasonId,
            costModel,
            baseRateOverride: input.baseRateOverride ?? null,
            expectedTeamsCount: input.expectedTeamsCount,
            expectedGamedaysCount: 0,
            expectedTeamsPerGameday: 0,
            offerId: offer._id,
          })),
          session ? { session } : {}
        );

        if (session) await session.commitTransaction();

        return {
          ...normalizeOffer(offer),
          configs: configs.map(normalizeConfig),
        };
      } catch (err: any) {
        if (session) await session.abortTransaction();
        if (err.code === 11000) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'An offer for this association/season already exists.',
          });
        }
        throw err;
      } finally {
        if (session) await session.endSession();
      }
    }),

  update: adminProcedure
    .input(z.object({
      id: z.string(),
      data: UpdateOfferSchema.extend({
        associationId: z.string().optional(),
        seasonId: z.number().int().positive().optional(),
        costModel: z.enum(['flatFee', 'perGameDay']).optional(),
        baseRateOverride: z.number().positive().nullable().optional(),
        expectedTeamsCount: z.number().int().min(0).optional(),
      })
    }))
    .mutation(async ({ input }) => {
      const offer = await Offer.findById(input.id);
      if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });

      if (offer.status !== 'draft') {
        // Only allow status updates if not draft
        if (input.data.status) offer.status = input.data.status;
        if (input.data.sentAt) offer.sentAt = input.data.sentAt;
        if (input.data.acceptedAt) offer.acceptedAt = input.data.acceptedAt;
        await offer.save();
        return normalizeOffer(offer);
      }

      // FULL EDIT FOR DRAFTS
      if (input.data.status) offer.status = input.data.status;
      if (input.data.contactId) offer.contactId = input.data.contactId as any;
      if (input.data.associationId) offer.associationId = input.data.associationId;
      if (input.data.seasonId) offer.seasonId = input.data.seasonId;
      
      const newLeagueIds = input.data.leagueIds || offer.leagueIds;
      const seasonId = input.data.seasonId || offer.seasonId;
      const costModel = input.data.costModel === 'perGameDay' ? 'GAMEDAY' : 'SEASON';

      // Always refresh configs for draft to ensure they match current pricing settings
      // Simple strategy: delete and recreate if leagues or pricing settings changed
      if (input.data.leagueIds || input.data.costModel || input.data.baseRateOverride !== undefined || input.data.expectedTeamsCount !== undefined || input.data.seasonId) {
        await FinancialConfig.deleteMany({ offerId: offer._id });
        
        await FinancialConfig.insertMany(
          newLeagueIds.map((leagueId) => ({
            leagueId,
            seasonId,
            costModel,
            baseRateOverride: input.data.baseRateOverride !== undefined ? input.data.baseRateOverride : null,
            expectedTeamsCount: input.data.expectedTeamsCount ?? 0,
            expectedGamedaysCount: 0,
            expectedTeamsPerGameday: 0,
            offerId: offer._id,
          }))
        );
        
        offer.leagueIds = newLeagueIds;
      }

      await offer.save();

      const configs = await FinancialConfig.find({ offerId: offer._id }).lean();
      const contact = await Contact.findById(offer.contactId).lean();

      return {
        ...normalizeOffer(offer),
        contact: contact ? normalizeContact(contact) : undefined,
        configs: configs.map(normalizeConfig),
      };
    }),

  delete: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const offer = await Offer.findById(input.id);
      if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });

      if (offer.status !== 'draft') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Only draft offers can be deleted.',
        });
      }

      // Delete all associated configs
      await FinancialConfig.deleteMany({ offerId: offer._id });

      // Delete offer
      await Offer.findByIdAndDelete(input.id);

      return { success: true };
    }),

  markSent: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const offer = await Offer.findByIdAndUpdate(
        input.id,
        { status: 'sent', sentAt: new Date() },
        { returnDocument: 'after' }
      ).lean();

      if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });
      return normalizeOffer(offer);
    }),

  markAccepted: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const offer = await Offer.findByIdAndUpdate(
        input.id,
        { status: 'accepted', acceptedAt: new Date() },
        { returnDocument: 'after' }
      ).lean();

      if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });
      return normalizeOffer(offer);
    }),

  markRejected: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const offer = await Offer.findByIdAndUpdate(
        input.id,
        { status: 'rejected' },
        { returnDocument: 'after' }
      ).lean();

      if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });
      return normalizeOffer(offer);
    }),

  /**
   * Partial acceptance: the ticked lines stay on this offer, which is marked accepted;
   * the unticked lines move into a suboffer that keeps the original's `sentAt` but is not
   * re-sent and gets no offer number / Drive document. The source keeps its number and PDF.
   */
  split: adminProcedure
    .input(z.object({
      id: z.string(),
      acceptedLineIndexes: z.array(z.number().int().min(0)),
    }))
    .mutation(async ({ input }) => {
      const offer = await Offer.findById(input.id);
      if (!offer) throw new TRPCError({ code: 'NOT_FOUND' });

      if (offer.status !== 'sent') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Only sent offers can be split for partial acceptance.',
        });
      }

      if (await Invoice.exists({ offerId: offer._id })) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'An offer that already has an invoice cannot be split.',
        });
      }

      // Materialise the lines the user picked from: stored lines if the offer has any,
      // otherwise the same config-derived lines `get` shows. `toObject()` turns the
      // Mongoose subdocuments into plain objects (spreading a subdocument does not
      // copy its schema fields).
      const storedLines = ((offer.toObject() as any).lines ?? []) as OfferLine[];
      let effectiveLines: OfferLine[];
      if (storedLines.length) {
        effectiveLines = storedLines.map((line) => ({ ...line }));
      } else {
        // Same deterministic order as `get` so `acceptedLineIndexes` refers to the
        // lines the client showed.
        const configs = await FinancialConfig.find({ offerId: offer._id }).sort({ _id: 1 }).lean();
        const leaguesMap = await fetchLeaguesMap(configs.map((c) => c.leagueId));
        effectiveLines = linesFromConfigs(configs.map((c) => computeConfigPrices(c)), leaguesMap);
      }

      const indexes = input.acceptedLineIndexes;
      if (indexes.length === 0) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Select at least one accepted line.' });
      }
      if (new Set(indexes).size !== indexes.length) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Each line can only be selected once.' });
      }
      if (indexes.some((index) => index >= effectiveLines.length)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Line selection is out of range.' });
      }
      if (indexes.length === effectiveLines.length) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'At least one line must remain for the suboffer; use Mark as Accepted for a full acceptance.',
        });
      }

      const acceptedSet = new Set(indexes);
      const acceptedLines = effectiveLines.filter((_, index) => acceptedSet.has(index));
      const remainingLines = effectiveLines.filter((_, index) => !acceptedSet.has(index));

      for (const [side, lines] of [['accepted', acceptedLines], ['suboffer', remainingLines]] as const) {
        const invalid = validateOfferLines(lines);
        if (invalid) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `${side === 'accepted' ? 'Accepted' : 'Suboffer'} line ${invalid.index + 1}: ${invalid.message}`,
          });
        }
      }

      const leaguesOf = (lines: OfferLine[]) =>
        [...new Set(lines.flatMap((line) => (line.leagueId == null ? [] : [line.leagueId])))];

      const acceptedLineLeagues = leaguesOf(acceptedLines);
      const movedLeagueIds = leaguesOf(remainingLines);
      if (acceptedLineLeagues.some((id) => movedLeagueIds.includes(id))) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'All lines of a league must stay on the same side of the split.',
        });
      }
      if (acceptedLineLeagues.length === 0 || movedLeagueIds.length === 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Each side of the split must contain at least one league.',
        });
      }

      const movedLeagueSet = new Set(movedLeagueIds);
      const sourceLeagueIds = offer.leagueIds.filter((id) => !movedLeagueSet.has(id));
      if (sourceLeagueIds.length === 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'At least one league must remain on the accepted offer.',
        });
      }

      const session = supportsTransactions() ? await Offer.startSession() : null;
      if (session) await session.startTransaction();

      try {
        const [suboffer] = await Offer.create(
          [{
            status: 'sent',
            associationId: offer.associationId,
            seasonId: offer.seasonId,
            leagueIds: movedLeagueIds,
            contactId: offer.contactId,
            lines: remainingLines,
            // The remainder was part of the original letter, so it is already sent —
            // but no new document is generated and nothing is re-sent.
            sentAt: offer.sentAt ?? new Date(),
            splitFromOfferId: offer._id,
          }],
          session ? { session } : {}
        );

        // Configs travel with their league: clone them onto the suboffer, move any
        // invoice discounts pointing at them, then drop the originals.
        const configQuery = FinancialConfig.find({
          offerId: offer._id,
          leagueId: { $in: movedLeagueIds },
        });
        if (session) configQuery.session(session);
        const movedConfigs = await configQuery;

        if (movedConfigs.length) {
          const clones = await FinancialConfig.insertMany(
            movedConfigs.map((config) => ({
              leagueId: config.leagueId,
              seasonId: config.seasonId,
              costModel: config.costModel,
              baseRateOverride: config.baseRateOverride,
              customPrice: config.customPrice,
              expectedTeamsCount: config.expectedTeamsCount,
              expectedGamedaysCount: config.expectedGamedaysCount,
              expectedTeamsPerGameday: config.expectedTeamsPerGameday,
              offerId: suboffer._id,
            })),
            session ? { session } : {}
          );
          const newConfigIdByLeagueId = new Map(clones.map((config) => [config.leagueId, config._id]));

          for (const oldConfig of movedConfigs) {
            const newConfigId = newConfigIdByLeagueId.get(oldConfig.leagueId);
            if (newConfigId) {
              await Discount.updateMany(
                { configId: oldConfig._id },
                { configId: newConfigId },
                session ? { session } : {}
              );
            }
          }

          await FinancialConfig.deleteMany(
            { _id: { $in: movedConfigs.map((config) => config._id) } },
            session ? { session } : {}
          );
        }

        // Leads follow the leagues they were linked to, so the pipeline shows the
        // accepted leagues on this offer and the open ones on the suboffer.
        await TrackedLeague.updateMany(
          { linkedOfferId: offer._id, leaguesphereLeagueId: { $in: movedLeagueIds } },
          { linkedOfferId: suboffer._id },
          session ? { session } : {}
        );

        offer.lines = acceptedLines;
        offer.leagueIds = sourceLeagueIds;
        offer.status = 'accepted';
        offer.acceptedAt = new Date();
        await offer.save(session ? { session } : {});

        if (session) await session.commitTransaction();

        return {
          offer: normalizeOffer(offer),
          suboffer: normalizeOffer(suboffer),
        };
      } catch (err) {
        if (session) await session.abortTransaction();
        throw err;
      } finally {
        if (session) await session.endSession();
      }
    }),

  updateConfig: adminProcedure
    .input(UpdateFinancialConfigSchema)
    .mutation(async ({ input }) => {
      const config = await FinancialConfig.findById(input.configId);
      if (!config) throw new TRPCError({ code: 'NOT_FOUND', message: 'Configuration not found' });

      config.customPrice = input.customPrice;
      await config.save();

      // Get league name from MySQL for normalization
      let leagueName = 'Unknown League';
      try {
        const pool = getMysqlPool();
        const [rows] = await pool.query<any[]>('SELECT name FROM gamedays_league WHERE id = ?', [config.leagueId]);
        if (rows && rows.length > 0) {
          leagueName = rows[0].name;
        }
      } catch (err) {
        console.error('Failed to fetch league name:', err);
      }

      return computeConfigPrices(config.toObject(), leagueName);
    }),

  setLines: adminProcedure
    .input(z.object({ id: z.string(), lines: z.array(OfferLineSchema) }))
    .mutation(async ({ input }) => {
      const offer = await loadDraft(input.id);
      const invalid = validateOfferLines(input.lines);
      if (invalid) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Zeile ${invalid.index + 1}: ${invalid.message}` });
      }
      offer.lines = input.lines;
      await offer.save();
      return normalizeOffer(offer);
    }),

  generateLines: adminProcedure
    .input(z.object({ id: z.string(), overwrite: z.boolean().optional() }))
    .mutation(async ({ input }) => {
      const offer = await loadDraft(input.id);
      if (offer.lines?.length && !input.overwrite) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Offer already has price lines.' });
      }
      const configs = await FinancialConfig.find({ offerId: offer._id }).sort({ _id: 1 }).lean();
      const leaguesMap = await fetchLeaguesMap(configs.map((c) => c.leagueId));
      offer.lines = linesFromConfigs(configs.map((c) => computeConfigPrices(c)), leaguesMap);
      await offer.save();
      return normalizeOffer(offer);
    }),

  updateLetter: adminProcedure
    .input(z.object({ id: z.string(), data: OfferLetterSchema.extend({ assignNumber: z.boolean().optional() }) }))
    .mutation(async ({ input }) => {
      const offer = await loadDraft(input.id);
      const { assignNumber, ...data } = input.data;
      // Object.assign would keep a key's old value when the client sends `null` to clear it
      // (e.g. a deleted Zusatztext/Schlusstext) instead of actually unsetting it, so a cleared
      // note kept printing on the PDF. `null` means "unset"; `undefined` keys are simply absent
      // (JSON drops them) and must not touch the stored value.
      for (const [key, value] of Object.entries(data)) {
        if (value === null) {
          offer.set(key, undefined);
        } else if (value !== undefined) {
          (offer as any)[key] = value;
        }
      }
      if (!offer.offerDate) offer.offerDate = new Date();
      if (assignNumber && !offer.offerNumber) offer.offerNumber = await generateOfferNumber(offer.offerDate);
      if (data.offerDate !== undefined && data.validUntil === undefined) {
        // offerDate changed in this request and validUntil wasn't explicitly set alongside it:
        // recompute the default so an earlier save's validUntil doesn't go stale.
        offer.validUntil = new Date(offer.offerDate.getTime() + 30 * DAY_MS);
      } else if (!offer.validUntil) {
        offer.validUntil = new Date(offer.offerDate.getTime() + 30 * DAY_MS);
      }
      try {
        await offer.save();
      } catch (err: any) {
        if (err.code === 11000) {
          throw new TRPCError({ code: 'CONFLICT', message: `Angebotsnummer ${offer.offerNumber} ist bereits vergeben.` });
        }
        throw err;
      }
      return normalizeOffer(offer);
    }),

  /** Renders the offer letter for preview (admin only); does not change the offer's status. */
  previewPdf: adminProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      const exists = await Offer.exists({ _id: input.id });
      if (!exists) throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer not found' });
      const data = await buildOfferPdfData(input.id);
      const pdf = await PdfService.generateOfferPdf(data);
      return { filename: PdfService.generateFilename(data.offerNumber, data.seasonName), base64: pdf.toString('base64') };
    }),
});
