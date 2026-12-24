import { report } from '@@/utils/report';
import { SESSION_ALARM, onSessionAlarm } from '@@/utils/session';
import { TRASH_ALARM, purgeExpired } from '@@/utils/trash';

// An alarm which is there keeps its time: the background starts often
async function setTrashAlarm(): Promise<void> {
	if (await browser.alarms.get(TRASH_ALARM)) return;
	await browser.alarms.create(TRASH_ALARM, {
		delayInMinutes: 1,
		periodInMinutes: 720,
	});
}

export default defineBackground(() => {
	browser.alarms.onAlarm.addListener((alarm) => {
		// Session expired: lock the vault
		if (alarm.name === SESSION_ALARM) void onSessionAlarm();
		if (alarm.name === TRASH_ALARM) void purgeExpired().catch(report);
	});
	const start = () => void setTrashAlarm().catch(report);
	start();
	// Firefox forgets alarms when it quits, and only this wakes the background
	browser.runtime.onStartup.addListener(start);
});
