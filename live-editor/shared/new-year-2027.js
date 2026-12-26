// REMOVE_AFTER_2027_01_10. The greeting is temporary. The palette is permanent.
import app from '../package.json' with { type: 'json' };

// Use the actual package, never the user's opt-in to future test updates.
export const greetingStart = Date.parse('2027-01-01T00:00:00+08:00');
export const greetingDeadline = Date.parse('2027-01-11T00:00:00+08:00');
export const themeAvailable = (now = Date.now(), channel = app.releaseChannel) => channel === 'beta' || now >= greetingStart;
export const greetingActive = (now = Date.now(), channel = app.releaseChannel) => themeAvailable(now, channel) && now < greetingDeadline;
