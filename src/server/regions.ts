/** MagicMirror² screen regions, top to bottom. */
export const REGIONS = [
	"top_bar",
	"top_left",
	"top_center",
	"top_right",
	"upper_third",
	"middle_center",
	"lower_third",
	"bottom_left",
	"bottom_center",
	"bottom_right",
	"bottom_bar",
	"fullscreen_above",
	"fullscreen_below"
] as const;

export type Region = (typeof REGIONS)[number];
export const isRegion = (s: unknown): s is Region => typeof s === "string" && (REGIONS as readonly string[]).includes(s);
