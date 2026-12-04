/**
 * Friendlier labels for common settings of MagicMirror²'s built-in modules. Every other setting
 * still gets a form field, inferred from the module's own defaults.
 * `secret: true` marks values that are stored in the encrypted store rather than in config.js.
 */
export interface FieldHint {
	title?: string;
	description?: string;
	enum?: (string | number)[];
	secret?: boolean;
	advanced?: boolean;
}

export const FIELD_HINTS: Record<string, Record<string, FieldHint>> = {
	clock: {
		displayType: { title: "Clock style", enum: ["digital", "analog", "both"] },
		timeFormat: { title: "Hours", enum: [12, 24] },
		displaySeconds: { title: "Show seconds" },
		showDate: { title: "Show date" },
		showWeek: { title: "Show week number" },
		timezone: { title: "Time zone", description: "Leave empty to use the device's time zone, or e.g. America/New_York" }
	},
	calendar: {
		calendars: {
			title: "Calendars",
			description: "Each calendar's iCal link. For Google Calendar: Settings → your calendar → Integrate calendar → Secret address in iCal format."
		},
		maximumEntries: { title: "Events to show" },
		maximumNumberOfDays: { title: "Days ahead" },
		fade: { title: "Fade later events" },
		showLocation: { title: "Show location" }
	},
	weather: {
		weatherProvider: {
			title: "Weather source",
			enum: ["openmeteo", "openweathermap", "weathergov", "pirateweather", "weatherbit", "weatherflow", "ukmetoffice", "envcanada", "smhi", "yr"],
			description: "Open-Meteo and weather.gov need no API key."
		},
		type: { title: "Show", enum: ["current", "forecast", "hourly"] },
		lat: { title: "Latitude" },
		lon: { title: "Longitude" },
		apiKey: { title: "API key", secret: true },
		units: { title: "Units", enum: ["metric", "imperial"] }
	},
	newsfeed: {
		feeds: { title: "News feeds", description: "RSS feed links with a title for each" },
		showSourceTitle: { title: "Show source name" },
		showPublishDate: { title: "Show publish time" }
	},
	compliments: {
		compliments: { title: "Compliments", description: "Lists of messages by time of day (morning, afternoon, evening, anytime)" },
		updateInterval: { title: "Change every (ms)" }
	}
};
