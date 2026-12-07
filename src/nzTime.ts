// New Zealand dates, and the 10-minute steps through them that every estimate
// is made on. Nothing here imports anything, so it runs under Node too.

const NZ_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" });
const STEP_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// An instant's NZ date, YYYY-MM-DD.
export function nzDate(instant: Date): string {
	return NZ_DATE.format(instant);
}

// The calendar day before a YYYY-MM-DD date.
export function previousDate(date: string): string {
	const day = new Date(`${date}T00:00:00Z`);
	day.setUTCDate(day.getUTCDate() - 1);
	return day.toISOString().slice(0, 10);
}

// An NZ date's 10-minute steps, epoch ms: 144, or 138 or 150 when the clocks change.
export function daySteps(date: string): number[] {
	const steps: number[] = [];
	const midnightUtc = Date.parse(`${date}T00:00:00Z`);
	for (let time = midnightUtc - 14 * HOUR_MS; time < midnightUtc + 12 * HOUR_MS; time += STEP_MS) {
		if (nzDate(new Date(time)) === date) steps.push(time);
	}
	return steps;
}
