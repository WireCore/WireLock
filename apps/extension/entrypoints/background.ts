import { SESSION_ALARM, onSessionAlarm } from '@@/utils/session';

export default defineBackground(() => {
	// Session expired: lock the vault
	browser.alarms.onAlarm.addListener((alarm) => {
		if (alarm.name === SESSION_ALARM) void onSessionAlarm();
	});
});
