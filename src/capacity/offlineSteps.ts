import type { CapacityStep } from "./dispatchedSolar";

// A farm-sized step the registry still has, but which grid load shows has
// stopped generating. It's matched to the step findCapacitySteps finds at
// its NSP and month, and taken out of distributed_mw from `from` on.
export interface OfflineStep {
	nsp: string;
	monthEnd: string; // the step's
	from: string; // when it stopped generating, YYYY-MM-DD
}

export const OFFLINE_STEPS: OfflineStep[] = [
	// Maungaturoto's 4.5 MW of May 2024, probably Naumai (4.8 MW, south of
	// Dargaville). From 4 October 2026, Maungaturoto's lightest midday load
	// rose about 2.5 MW despite the spring sun, while its night load and its
	// dispatched farms (Papareireiā, Te Puna Mauri ō Omaru) carried on as
	// before, and its load went from fitting 1.16 times the estimate to 0.3.
	{ nsp: "MTO0331NPOWGN", monthEnd: "2024-05-31", from: "2026-10-04" },
];

// Where offline capacity goes, as changes at each step's NSP: off from the
// last month end before it stopped, since a date's capacity is built on the
// latest snapshot on or before it, until the registry takes the step off
// itself (see followRemoval), when there's nothing left to take out.
// `offline` gives offline_mw (summed to each month), `steps` the matching
// changes to step_mw, so it stops being modelled as a farm and isn't mistaken
// for a fall in rooftop growth.
export function offlineParts(
	steps: CapacityStep[],
	offlineSteps = OFFLINE_STEPS,
): { offline: CapacityStep[]; steps: CapacityStep[]; unmatched: OfflineStep[] } {
	const offline: CapacityStep[] = [];
	const unmatched: OfflineStep[] = [];
	for (const off of offlineSteps) {
		const step = steps.find((step) => step.nsp === off.nsp && step.monthEnd === off.monthEnd);
		if (!step) {
			unmatched.push(off);
			continue;
		}
		const monthEnd = lastMonthEndBefore(off.from);
		if (step.removedMonthEnd && step.removedMonthEnd <= monthEnd) continue;
		offline.push({ nsp: step.nsp, monthEnd, mw: step.mw });
		if (step.removedMonthEnd) offline.push({ nsp: step.nsp, monthEnd: step.removedMonthEnd, mw: -step.mw });
	}
	return { offline, steps: offline.map((part) => ({ ...part, mw: -part.mw })), unmatched };
}

function lastMonthEndBefore(date: string): string {
	const firstOfMonth = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
	return new Date(firstOfMonth.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
