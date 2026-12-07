import type { HimawariReadingsSource } from "../../src/himawari/readings";
import { daySteps } from "../../src/nzTime";

// Himawari readings of one NZ day, as a test has them: each GXP under
// overcast light (all diffuse, none direct) of `ghi(gxp, time)` W/m², with no
// reading where that's null. Other days have none.
export function overcastReadings(
	date: string,
	ghi: (gxp: string, time: number) => number | null,
	{ version = "1 144", complete = true } = {},
): HimawariReadingsSource {
	return async (asked, gxps) => {
		if (asked !== date) return null;
		const times = daySteps(date);
		return {
			date,
			times,
			gxps: Object.fromEntries(
				gxps.map(({ id }) => {
					const values = times.map((time) => ghi(id, time));
					return [id, { ghiWm2: values, dniWm2: values.map((value) => (value === null ? null : 0)), dhiWm2: values }];
				}),
			),
			version,
			complete,
		};
	};
}
