import { SESSION_ALARM, endSession } from '@@/utils/session';

export default defineBackground(() => {
  console.log('Hello background!', { id: browser.runtime.id });

  // Sitzung abgelaufen: Tresor sperren
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SESSION_ALARM) endSession();
  });
});
