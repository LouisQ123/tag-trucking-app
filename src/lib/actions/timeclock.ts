"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { hashPin } from "@/lib/pin";
import { easternDateOf, easternInstant, todayEasternISO } from "@/lib/workWeek";
import { clockAlertConfigured, sendClockInAlert } from "@/lib/clockAlert";
import { sendDailySummaryFor } from "@/lib/dailySummaryRun";

type Result = { error: string } | { ok: true };

export async function setDriverPin(driverId: string, pin: string): Promise<Result> {
  await requireAdmin();
  if (!driverId) return { error: "Pick a driver." };
  if (!/^\d{4}$/.test(pin)) return { error: "The PIN must be exactly 4 digits." };

  const supabase = await createClient();
  const { error } = await supabase
    .from("drivers")
    .update({ pin_hash: hashPin(pin), pin_failed_count: 0, pin_locked_until: null })
    .eq("id", driverId);
  if (error) return { error: error.message };
  revalidatePath(`/admin/roster/${driverId}`);
  return { ok: true };
}

export async function clearDriverPin(driverId: string): Promise<Result> {
  await requireAdmin();
  const supabase = await createClient();
  const { error } = await supabase
    .from("drivers")
    .update({ pin_hash: null, pin_failed_count: 0, pin_locked_until: null })
    .eq("id", driverId);
  if (error) return { error: error.message };
  revalidatePath(`/admin/roster/${driverId}`);
  return { ok: true };
}

export interface PunchInput {
  date: string; // "YYYY-MM-DD" — the day they clocked in (Eastern)
  timeIn: string; // "HH:MM"
  timeOut: string; // "HH:MM" or "" for still clocked in
  truck: string;
  company: string;
  job: string;
  ticketNumber: string;
  // Hours the job guaranteed for this shift; blank = none.
  guaranteedHours: string;
}

function parseGuaranteed(v: string): { value: number | null } | { error: string } {
  const t = v.trim();
  if (!t) return { value: null };
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0 || n > 24) return { error: "Guaranteed hours must be a number between 0 and 24." };
  return { value: Math.round(n * 100) / 100 };
}

// Out earlier than in means the shift ran past midnight.
function instants(input: PunchInput): { clockIn: Date; clockOut: Date | null } | { error: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !/^\d{1,2}:\d{2}/.test(input.timeIn)) {
    return { error: "Enter the date and clock-in time." };
  }
  const clockIn = easternInstant(input.date, input.timeIn);
  if (!input.timeOut) return { clockIn, clockOut: null };
  let clockOut = easternInstant(input.date, input.timeOut);
  if (clockOut < clockIn) clockOut = new Date(clockOut.getTime() + 24 * 3600000);
  return { clockIn, clockOut };
}

export async function updatePunch(id: string, input: PunchInput): Promise<Result> {
  await requireAdmin();
  const times = instants(input);
  if ("error" in times) return times;
  const guaranteed = parseGuaranteed(input.guaranteedHours);
  if ("error" in guaranteed) return guaranteed;

  const supabase = await createClient();
  const { error } = await supabase
    .from("time_punches")
    .update({
      guaranteed_hours: guaranteed.value,
      work_date: easternDateOf(times.clockIn),
      clock_in: times.clockIn.toISOString(),
      clock_out: times.clockOut ? times.clockOut.toISOString() : null,
      truck_number: input.truck.trim() || null,
      company: input.company.trim() || null,
      job: input.job.trim() || null,
      ticket_number: input.ticketNumber.trim() || null,
      edited: true,
    })
    .eq("id", id);
  if (error) {
    return { error: error.code === "23505" ? "That person already has another open punch." : error.message };
  }
  revalidatePath("/admin/timeclock");
  revalidatePath("/admin/paystubs");
  return { ok: true };
}

export async function deletePunch(id: string): Promise<Result> {
  await requireAdmin();
  const supabase = await createClient();
  const { error } = await supabase.from("time_punches").delete().eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/admin/timeclock");
  revalidatePath("/admin/paystubs");
  return { ok: true };
}

// For a missed punch — an admin adds the whole shift by hand.
export async function addPunch(driverId: string, input: PunchInput): Promise<Result> {
  await requireAdmin();
  const times = instants(input);
  if ("error" in times) return times;
  const guaranteed = parseGuaranteed(input.guaranteedHours);
  if ("error" in guaranteed) return guaranteed;

  const supabase = await createClient();
  const { data: driver } = await supabase.from("drivers").select("id, full_name").eq("id", driverId).maybeSingle();
  if (!driver) return { error: "Pick a driver." };

  const { error } = await supabase.from("time_punches").insert({
    driver_id: driver.id,
    driver_name: driver.full_name,
    work_date: easternDateOf(times.clockIn),
    clock_in: times.clockIn.toISOString(),
    clock_out: times.clockOut ? times.clockOut.toISOString() : null,
    truck_number: input.truck.trim() || null,
    company: input.company.trim() || null,
    job: input.job.trim() || null,
    ticket_number: input.ticketNumber.trim() || null,
    guaranteed_hours: guaranteed.value,
    edited: true,
  });
  if (error) {
    return { error: error.code === "23505" ? "That person is already clocked in." : error.message };
  }
  revalidatePath("/admin/timeclock");
  revalidatePath("/admin/paystubs");
  return { ok: true };
}

// Lets someone clock in/out from anywhere instead of only at the yard.
export async function setClockAnywhere(driverId: string, allowed: boolean): Promise<Result> {
  await requireAdmin();
  const supabase = await createClient();
  const { error } = await supabase.from("drivers").update({ clock_anywhere: allowed }).eq("id", driverId);
  if (error) return { error: error.message };
  revalidatePath(`/admin/roster/${driverId}`);
  return { ok: true };
}

// Sends a sample clock-in email so the setup can be checked without waiting for
// a real clock-in.
export async function sendTestClockAlert(): Promise<{ error: string } | { ok: true }> {
  await requireAdmin();
  if (!clockAlertConfigured()) {
    return { error: "Email alerts aren't set up yet (needs RESEND_API_KEY and CLOCK_ALERT_TO)." };
  }
  const result = await sendClockInAlert({
    name: "Test Driver",
    clockInISO: new Date().toISOString(),
    truck: "V5",
    company: "P3 Contractors/Carney",
    job: "3950 N Delaware Ave",
  });
  return result.ok ? { ok: true } : { error: result.error };
}

// Emails today's hours summary now, instead of waiting for tonight's.
export async function emailTodaysSummary(): Promise<{ error: string } | { ok: true; message: string }> {
  await requireAdmin();
  if (!clockAlertConfigured()) {
    return { error: "Email alerts aren't set up yet (needs RESEND_API_KEY and CLOCK_ALERT_TO)." };
  }
  const result = await sendDailySummaryFor(todayEasternISO());
  if (result.sent) {
    return { ok: true, message: `Sent: ${result.drivers} driver${result.drivers === 1 ? "" : "s"}, ${result.totalHours} hours.` };
  }
  return { error: result.error ?? result.reason ?? "Couldn't send the summary." };
}
