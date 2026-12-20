import { and, desc, eq, gt, sql } from "drizzle-orm";
import { Router, type IRouter } from "express";
import rateLimit from "express-rate-limit";
import Stripe from "stripe";
import {
  db,
  notificationsTable,
  tutorAvailabilityTable,
  tutorBookingsTable,
  tutorProfilesTable,
  usersTable,
} from "@workspace/db";
import { logger } from "../lib/logger";
import { currentUser, requireAuthenticated, requireRoles } from "../middleware/auth";

const router: IRouter = Router();
const bookingLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

let stripeClient: Stripe | null = null;
function stripe() {
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) throw Object.assign(new Error("Payments are not configured."), { status: 503 });
  stripeClient ??= new Stripe(secret);
  return stripeClient;
}

function validDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

async function sendBookingEmails(bookingId: number) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.BOOKING_EMAIL_FROM;
  const appUrl = process.env.PUBLIC_APP_URL;
  if (!apiKey || !from || !appUrl) {
    logger.error({ bookingId }, "Booking email configuration is incomplete");
    return;
  }

  const [record] = await db
    .select({
      booking: tutorBookingsTable,
      slot: tutorAvailabilityTable,
      studentName: usersTable.name,
      studentEmail: usersTable.email,
    })
    .from(tutorBookingsTable)
    .innerJoin(tutorAvailabilityTable, eq(tutorBookingsTable.availabilityId, tutorAvailabilityTable.id))
    .innerJoin(usersTable, eq(tutorBookingsTable.studentId, usersTable.id))
    .where(eq(tutorBookingsTable.id, bookingId));
  if (!record) return;

  const [tutor] = await db
    .select({ name: usersTable.name, email: usersTable.email, subjects: tutorProfilesTable.subjects })
    .from(tutorProfilesTable)
    .innerJoin(usersTable, eq(tutorProfilesTable.userId, usersTable.id))
    .where(eq(usersTable.id, record.booking.tutorUserId));
  if (!tutor) return;

  const time = new Intl.DateTimeFormat("en", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(record.slot.startsAt);
  const safeStudent = escapeHtml(record.studentName);
  const safeTutor = escapeHtml(tutor.name);
  const safeSubjects = escapeHtml(tutor.subjects);
  const base = appUrl.replace(/\/$/, "");
  const messages = [
    {
      to: tutor.email,
      subject: "A student booked your class",
      html: `<p>Hello ${safeTutor},</p><p>${safeStudent} paid for your ${safeSubjects} class scheduled for ${time} UTC.</p><p><a href="${base}/dashboard?tab=bookings">Open your tutor workspace</a></p>`,
    },
    {
      to: record.studentEmail,
      subject: "Your tutoring class is confirmed",
      html: `<p>Hello ${safeStudent},</p><p>Your paid ${safeSubjects} class with ${safeTutor} is confirmed for ${time} UTC.</p><p><a href="${base}/dashboard?tab=bookings">View your booking</a></p>`,
    },
  ];

  for (const message of messages) {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from, ...message }),
      });
      if (!response.ok) {
        logger.error({ bookingId, status: response.status }, "Booking confirmation email failed");
      }
    } catch (error) {
      logger.error({ err: error, bookingId }, "Booking confirmation email failed");
    }
  }
}

router.get("/tutors", async (_req, res, next) => {
  try {
    const tutors = await db
      .select({
        profile: tutorProfilesTable,
        name: usersTable.name,
      })
      .from(tutorProfilesTable)
      .innerJoin(usersTable, eq(tutorProfilesTable.userId, usersTable.id))
      .where(and(eq(usersTable.status, "active"), eq(usersTable.role, "tutor")));
    const slots = await db
      .select()
      .from(tutorAvailabilityTable)
      .where(and(eq(tutorAvailabilityTable.status, "available"), gt(tutorAvailabilityTable.startsAt, new Date())));
    res.json(tutors.map(({ profile, name }) => ({
      id: profile.id,
      name,
      subjects: profile.subjects,
      bio: profile.bio,
      priceCents: profile.priceCents,
      currency: profile.currency,
      availability: slots
        .filter(slot => slot.tutorProfileId === profile.id)
        .map(slot => ({ id: slot.id, startsAt: slot.startsAt, endsAt: slot.endsAt })),
    })));
  } catch (error) {
    next(error);
  }
});

router.get("/tutors/me", requireAuthenticated, requireRoles("tutor"), async (_req, res, next) => {
  try {
    const user = currentUser(res);
    const [profile] = await db
      .select()
      .from(tutorProfilesTable)
      .where(eq(tutorProfilesTable.userId, user.id));
    const availability = profile
      ? await db.select().from(tutorAvailabilityTable).where(eq(tutorAvailabilityTable.tutorProfileId, profile.id))
      : [];
    res.json({ profile: profile ?? null, availability });
  } catch (error) {
    next(error);
  }
});

router.put("/tutors/me", requireAuthenticated, requireRoles("tutor"), async (req, res, next) => {
  try {
    const user = currentUser(res);
    const subjects = typeof req.body?.subjects === "string" ? req.body.subjects.trim() : "";
    const bio = typeof req.body?.bio === "string" ? req.body.bio.trim() : "";
    const priceCents = req.body?.priceCents;
    if (!subjects || subjects.length > 200 || bio.length > 2000 || !Number.isInteger(priceCents) || priceCents < 100 || priceCents > 10000000) {
      res.status(400).json({ error: "Enter subjects, a bio under 2,000 characters, and a class price from $1 to $100,000." });
      return;
    }
    const [profile] = await db
      .insert(tutorProfilesTable)
      .values({ userId: user.id, subjects, bio, priceCents })
      .onConflictDoUpdate({
        target: tutorProfilesTable.userId,
        set: { subjects, bio, priceCents, updatedAt: new Date() },
      })
      .returning();
    res.json(profile);
  } catch (error) {
    next(error);
  }
});

router.post("/tutors/me/availability", requireAuthenticated, requireRoles("tutor"), async (req, res, next) => {
  try {
    const user = currentUser(res);
    const startsAt = validDate(req.body?.startsAt);
    const endsAt = validDate(req.body?.endsAt);
    if (!startsAt || !endsAt || startsAt <= new Date() || endsAt <= startsAt || endsAt.getTime() - startsAt.getTime() < 30 * 60 * 1000 || endsAt.getTime() - startsAt.getTime() > 4 * 60 * 60 * 1000) {
      res.status(400).json({ error: "Choose a future class time between 30 minutes and 4 hours long." });
      return;
    }

    const [slot] = await db.transaction(async tx => {
      const [profile] = await tx
        .select()
        .from(tutorProfilesTable)
        .where(eq(tutorProfilesTable.userId, user.id))
        .for("update");
      if (!profile) return [];
      const [overlap] = await tx
        .select({ id: tutorAvailabilityTable.id })
        .from(tutorAvailabilityTable)
        .where(and(
          eq(tutorAvailabilityTable.tutorProfileId, profile.id),
          sql`${tutorAvailabilityTable.startsAt} < ${endsAt} AND ${tutorAvailabilityTable.endsAt} > ${startsAt}`,
        ))
        .limit(1);
      if (overlap) return [];
      return tx.insert(tutorAvailabilityTable).values({ tutorProfileId: profile.id, startsAt, endsAt }).returning();
    });
    if (!slot) {
      res.status(409).json({ error: "Set up your tutor profile first, or choose a time that does not overlap another class." });
      return;
    }
    res.status(201).json(slot);
  } catch (error) {
    next(error);
  }
});

router.delete("/tutors/me/availability/:id", requireAuthenticated, requireRoles("tutor"), async (req, res, next) => {
  try {
    const user = currentUser(res);
    const slotId = Number(req.params.id);
    const [profile] = await db.select().from(tutorProfilesTable).where(eq(tutorProfilesTable.userId, user.id));
    if (!profile || !Number.isSafeInteger(slotId)) {
      res.status(404).json({ error: "Available class time not found." });
      return;
    }
    const [deleted] = await db
      .delete(tutorAvailabilityTable)
      .where(and(
        eq(tutorAvailabilityTable.id, slotId),
        eq(tutorAvailabilityTable.tutorProfileId, profile.id),
        eq(tutorAvailabilityTable.status, "available"),
      ))
      .returning({ id: tutorAvailabilityTable.id });
    if (!deleted) {
      res.status(409).json({ error: "Only unbooked class times can be removed." });
      return;
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.post("/bookings/checkout", bookingLimit, requireAuthenticated, requireRoles("student", "customer"), async (req, res, next) => {
  let bookingId: number | undefined;
  try {
    const user = currentUser(res);
    const availabilityId = req.body?.availabilityId;
    const publicUrl = process.env.PUBLIC_APP_URL?.replace(/\/$/, "");
    if (!Number.isSafeInteger(availabilityId) || !publicUrl || !process.env.RESEND_API_KEY || !process.env.BOOKING_EMAIL_FROM) {
      res.status(503).json({ error: "Booking checkout is not fully configured." });
      return;
    }
    const [created] = await db.transaction(async tx => {
      const [slot] = await tx
        .select()
        .from(tutorAvailabilityTable)
        .where(eq(tutorAvailabilityTable.id, availabilityId))
        .for("update");
      if (!slot || slot.status !== "available" || slot.startsAt <= new Date()) return [];
      const [profile] = await tx.select().from(tutorProfilesTable).where(eq(tutorProfilesTable.id, slot.tutorProfileId));
      if (!profile || profile.userId === user.id) return [];
      const [updatedSlot] = await tx
        .update(tutorAvailabilityTable)
        .set({ status: "reserved" })
        .where(and(eq(tutorAvailabilityTable.id, slot.id), eq(tutorAvailabilityTable.status, "available")))
        .returning({ id: tutorAvailabilityTable.id });
      if (!updatedSlot) return [];
      return tx.insert(tutorBookingsTable).values({
        availabilityId: slot.id,
        studentId: user.id,
        tutorUserId: profile.userId,
        amountCents: profile.priceCents,
        currency: profile.currency,
      }).returning();
    });
    if (!created) {
      res.status(409).json({ error: "That class time is no longer available." });
      return;
    }
    bookingId = created.id;

    const [tutor] = await db
      .select({ name: usersTable.name, subjects: tutorProfilesTable.subjects })
      .from(tutorProfilesTable)
      .innerJoin(usersTable, eq(tutorProfilesTable.userId, usersTable.id))
      .where(eq(tutorProfilesTable.userId, created.tutorUserId));
    const [slot] = await db.select().from(tutorAvailabilityTable).where(eq(tutorAvailabilityTable.id, created.availabilityId));
    if (!tutor || !slot) throw new Error("The selected class time could not be loaded.");
    const session = await stripe().checkout.sessions.create({
      mode: "payment",
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: created.currency,
          unit_amount: created.amountCents,
          product_data: {
            name: `${tutor.subjects} class with ${tutor.name}`,
            description: new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(slot.startsAt) + " UTC",
          },
        },
      }],
      metadata: { bookingId: String(created.id) },
      success_url: `${publicUrl}/dashboard?tab=bookings&payment=success`,
      cancel_url: `${publicUrl}/dashboard?tab=bookings&payment=cancelled`,
    }, { idempotencyKey: `tutor-booking-${created.id}` });
    await db.update(tutorBookingsTable)
      .set({ stripeCheckoutSessionId: session.id, updatedAt: new Date() })
      .where(eq(tutorBookingsTable.id, created.id));
    res.json({ checkoutUrl: session.url });
  } catch (error) {
    if (bookingId) {
      await db.transaction(async tx => {
        await tx.update(tutorBookingsTable)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(and(eq(tutorBookingsTable.id, bookingId!), eq(tutorBookingsTable.status, "pending_payment")));
        await tx.update(tutorAvailabilityTable)
          .set({ status: "available" })
          .where(and(
            eq(tutorAvailabilityTable.id, sql`(select availability_id from tutor_bookings where id = ${bookingId})`),
            eq(tutorAvailabilityTable.status, "reserved"),
          ));
      });
    }
    next(error);
  }
});

router.get("/bookings/mine", requireAuthenticated, requireRoles("student", "customer", "tutor"), async (_req, res, next) => {
  try {
    const user = currentUser(res);
    const asTutor = user.role === "tutor";
    const records = await db
      .select({
        booking: tutorBookingsTable,
        slot: tutorAvailabilityTable,
        studentName: usersTable.name,
        tutorName: tutorProfilesTable.userId,
      })
      .from(tutorBookingsTable)
      .innerJoin(tutorAvailabilityTable, eq(tutorBookingsTable.availabilityId, tutorAvailabilityTable.id))
      .innerJoin(tutorProfilesTable, eq(tutorBookingsTable.tutorUserId, tutorProfilesTable.userId))
      .innerJoin(usersTable, eq(tutorBookingsTable.studentId, usersTable.id))
      .where(asTutor ? eq(tutorBookingsTable.tutorUserId, user.id) : eq(tutorBookingsTable.studentId, user.id))
      .orderBy(desc(tutorBookingsTable.createdAt));
    const names = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable);
    res.json(records.map(({ booking, slot, studentName }) => ({
      id: booking.id,
      status: booking.status,
      amountCents: booking.amountCents,
      currency: booking.currency,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
      studentName,
      tutorName: names.find(person => person.id === booking.tutorUserId)?.name ?? "Tutor",
    })));
  } catch (error) {
    next(error);
  }
});

router.patch("/bookings/:id/complete", requireAuthenticated, requireRoles("tutor"), async (req, res, next) => {
  try {
    const user = currentUser(res);
    const bookingId = Number(req.params.id);
    if (!Number.isSafeInteger(bookingId)) {
      res.status(404).json({ error: "Class booking not found." });
      return;
    }
    const [record] = await db
      .select({ booking: tutorBookingsTable, slot: tutorAvailabilityTable })
      .from(tutorBookingsTable)
      .innerJoin(tutorAvailabilityTable, eq(tutorBookingsTable.availabilityId, tutorAvailabilityTable.id))
      .where(and(eq(tutorBookingsTable.id, bookingId), eq(tutorBookingsTable.tutorUserId, user.id)));
    if (!record || record.booking.status !== "confirmed") {
      res.status(409).json({ error: "Only a confirmed class can be completed." });
      return;
    }
    if (record.slot.endsAt > new Date()) {
      res.status(409).json({ error: "This class can be completed at its scheduled end time." });
      return;
    }
    const [updated] = await db.update(tutorBookingsTable)
      .set({ status: "completed", updatedAt: new Date() })
      .where(and(eq(tutorBookingsTable.id, bookingId), eq(tutorBookingsTable.status, "confirmed")))
      .returning({ id: tutorBookingsTable.id });
    if (!updated) {
      res.status(409).json({ error: "This class was already updated." });
      return;
    }
    res.json({ id: updated.id, status: "completed" });
  } catch (error) {
    next(error);
  }
});

router.post("/webhooks/stripe", async (req, res) => {
  const signature = req.get("stripe-signature");
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!signature || !secret || !req.rawBody) {
    res.status(400).json({ error: "Stripe signature or webhook configuration is missing." });
    return;
  }

  let event: Stripe.Event;
  try {
    event = stripe().webhooks.constructEvent(req.rawBody, signature, secret);
  } catch {
    res.status(400).json({ error: "Invalid Stripe webhook signature." });
    return;
  }

  const session = event.data.object as Stripe.Checkout.Session;
  if (event.type === "checkout.session.completed" && session.payment_status === "paid") {
    const bookingId = Number(session.metadata?.bookingId);
    if (!Number.isSafeInteger(bookingId)) {
      res.status(200).json({ received: true });
      return;
    }
    const confirmedId = await db.transaction(async tx => {
      const [booking] = await tx.select().from(tutorBookingsTable)
        .where(eq(tutorBookingsTable.id, bookingId)).for("update");
      if (!booking || booking.status !== "pending_payment" || booking.stripeCheckoutSessionId !== session.id) return null;
      await tx.update(tutorBookingsTable)
        .set({
          status: "confirmed",
          stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
          updatedAt: new Date(),
        })
        .where(eq(tutorBookingsTable.id, booking.id));
      await tx.update(tutorAvailabilityTable)
        .set({ status: "booked" })
        .where(eq(tutorAvailabilityTable.id, booking.availabilityId));
      await tx.insert(notificationsTable).values([
        { userId: booking.studentId, type: "tutoring_booking", title: "Class confirmed", message: "Your payment was received and your tutoring class is confirmed." },
        { userId: booking.tutorUserId, type: "tutoring_booking", title: "New class booking", message: "A student paid for your tutoring class." },
      ]);
      return booking.id;
    });
    if (confirmedId) await sendBookingEmails(confirmedId);
  } else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    await db.transaction(async tx => {
      const [booking] = await tx.select().from(tutorBookingsTable)
        .where(eq(tutorBookingsTable.stripeCheckoutSessionId, session.id)).for("update");
      if (!booking || booking.status !== "pending_payment") return;
      await tx.update(tutorBookingsTable)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(eq(tutorBookingsTable.id, booking.id));
      await tx.update(tutorAvailabilityTable)
        .set({ status: "available" })
        .where(and(eq(tutorAvailabilityTable.id, booking.availabilityId), eq(tutorAvailabilityTable.status, "reserved")));
    });
  }
  res.json({ received: true });
});

export default router;