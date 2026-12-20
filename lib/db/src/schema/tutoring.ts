import { sql } from "drizzle-orm";
import {
  check,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { usersTable } from "./users";

export const tutorProfilesTable = pgTable(
  "tutor_profiles",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    subjects: text("subjects").notNull(),
    bio: text("bio").notNull().default(""),
    priceCents: integer("price_cents").notNull(),
    currency: text("currency").notNull().default("usd"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("tutor_profiles_user_id_idx").on(table.userId),
    check("tutor_profiles_price_positive", sql`${table.priceCents} > 0`),
  ],
);

export const tutorAvailabilityTable = pgTable(
  "tutor_availability",
  {
    id: serial("id").primaryKey(),
    tutorProfileId: integer("tutor_profile_id")
      .notNull()
      .references(() => tutorProfilesTable.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    status: text("status").notNull().default("available"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "tutor_availability_valid_time",
      sql`${table.endsAt} > ${table.startsAt}`,
    ),
    check(
      "tutor_availability_valid_status",
      sql`${table.status} in ('available', 'reserved', 'booked')`,
    ),
  ],
);

export const tutorBookingsTable = pgTable(
  "tutor_bookings",
  {
    id: serial("id").primaryKey(),
    availabilityId: integer("availability_id")
      .notNull()
      .references(() => tutorAvailabilityTable.id),
    studentId: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    tutorUserId: integer("tutor_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("usd"),
    status: text("status").notNull().default("pending_payment"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("tutor_bookings_availability_idx")
      .on(table.availabilityId)
      .where(sql`${table.status} <> 'cancelled'`),
    uniqueIndex("tutor_bookings_checkout_session_idx").on(
      table.stripeCheckoutSessionId,
    ),
    uniqueIndex("tutor_bookings_payment_intent_idx").on(
      table.stripePaymentIntentId,
    ),
    check("tutor_bookings_amount_positive", sql`${table.amountCents} > 0`),
    check(
      "tutor_bookings_valid_status",
      sql`${table.status} in ('pending_payment', 'confirmed', 'completed', 'cancelled')`,
    ),
  ],
);

export type TutorProfile = typeof tutorProfilesTable.$inferSelect;
export type TutorAvailability = typeof tutorAvailabilityTable.$inferSelect;
export type TutorBooking = typeof tutorBookingsTable.$inferSelect;