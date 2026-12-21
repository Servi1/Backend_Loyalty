const parseTimeToMinutes = (tStr) => {
  if (!tStr) return 0;
  const parts = String(tStr).trim().split(/\s+/);
  let [h, m] = parts[0].split(":").map(Number);
  if (Number.isNaN(h)) h = 0;
  if (Number.isNaN(m)) m = 0;
  if (parts[1]) {
    const period = parts[1].toUpperCase();
    if (period === "PM" && h < 12) h += 12;
    if (period === "AM" && h === 12) h = 0;
  }
  return h * 60 + m;
};

const getNowInTimezone = (tz = "Asia/Riyadh") => {
  const now = new Date();
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  const day = weekdayMap[get("weekday")] ?? now.getDay();
  const h = parseInt(get("hour"), 10) % 24;
  const m = parseInt(get("minute"), 10) || 0;
  return { day, nowMin: h * 60 + m };
};

const isBranchOpenNow = (branch) => {
  if (!branch) return { isOpen: false, reason: "Branch location not found." };
  if (branch.isOpen === false) {
    return { isOpen: false, reason: "Branch is currently marked as closed." };
  }

  const ws = branch.weeklySchedule;
  if (ws && typeof ws === "object" && Object.keys(ws).length > 0) {
    const { day, nowMin } = getNowInTimezone(branch.timezone || "Asia/Riyadh");
    const todayCfg = ws[String(day)];
    const prevDayCfg = ws[String((day + 6) % 7)];

    let open = false;
    if (todayCfg?.isOpen && Array.isArray(todayCfg.shifts)) {
      for (const sh of todayCfg.shifts) {
        if (!sh?.openTime || !sh?.closeTime) continue;
        const o = parseTimeToMinutes(sh.openTime);
        const c = parseTimeToMinutes(sh.closeTime);
        if (o === c || (o < c ? nowMin >= o && nowMin < c : nowMin >= o)) {
          open = true;
          break;
        }
      }
    }

    // Check overnight shift carried over from yesterday (e.g. Mon 1:00 PM -> Tue 3:00 AM)
    if (!open && prevDayCfg?.isOpen && Array.isArray(prevDayCfg.shifts)) {
      for (const sh of prevDayCfg.shifts) {
        if (!sh?.openTime || !sh?.closeTime) continue;
        const o = parseTimeToMinutes(sh.openTime);
        const c = parseTimeToMinutes(sh.closeTime);
        if (c < o && nowMin < c) {
          open = true;
          break;
        }
      }
    }

    if (!open) {
      return {
        isOpen: false,
        reason: "Branch is currently closed outside today's operating shifts.",
      };
    }
    return { isOpen: true };
  }

  if (!branch.openingTime || !branch.closingTime) {
    return { isOpen: true };
  }

  const openMin = parseTimeToMinutes(branch.openingTime);
  const closeMin = parseTimeToMinutes(branch.closingTime);
  if (openMin === closeMin) return { isOpen: true };

  const { nowMin } = getNowInTimezone(branch.timezone || "Asia/Riyadh");
  const open = openMin < closeMin
    ? nowMin >= openMin && nowMin < closeMin
    : nowMin >= openMin || nowMin < closeMin;

  if (!open) {
    return {
      isOpen: false,
      reason: `Branch is closed. Operating hours are ${branch.openingTime} to ${branch.closingTime}.`,
    };
  }
  return { isOpen: true };
};

const getScheduleWindowsForDate = (branch, targetDate) => {
  const ws = branch?.weeklySchedule;
  if (ws && typeof ws === "object" && Object.keys(ws).length > 0) {
    const dayOfWeek = new Date(`${targetDate}T12:00:00`).getDay();
    const dayCfg = ws[String(dayOfWeek)];
    if (!dayCfg || dayCfg.isOpen === false || !Array.isArray(dayCfg.shifts)) {
      return [];
    }
    return dayCfg.shifts
      .filter((s) => s?.openTime && s?.closeTime)
      .map((s) => {
        const startMin = parseTimeToMinutes(s.openTime);
        let endMin = parseTimeToMinutes(s.closeTime);
        if (endMin <= startMin) endMin += 24 * 60;
        return { startMin, endMin };
      });
  }

  let startMin = 9 * 60;
  let endMin = 21 * 60;
  if (branch?.openingTime && branch?.closingTime) {
    startMin = parseTimeToMinutes(branch.openingTime);
    endMin = parseTimeToMinutes(branch.closingTime);
  } else if (branch?.hours) {
    const match = branch.hours.match(/(\d+)(?::(\d+))?\s*(am|pm)?\s*-\s*(\d+)(?::(\d+))?\s*(am|pm)?/i);
    if (match) {
      let sh = parseInt(match[1], 10);
      const sm = match[2] ? parseInt(match[2], 10) : 0;
      let eh = parseInt(match[4], 10);
      const em = match[5] ? parseInt(match[5], 10) : 0;
      const sam = (match[3] || "").toLowerCase();
      const eam = (match[6] || "").toLowerCase();
      if (sam === "pm" && sh !== 12) sh += 12;
      if (sam === "am" && sh === 12) sh = 0;
      if (eam === "pm" && eh !== 12) eh += 12;
      if (eam === "am" && eh === 12) eh = 0;
      startMin = sh * 60 + sm;
      endMin = eh * 60 + em;
    }
  }
  if (endMin <= startMin) endMin += 24 * 60;
  return [{ startMin, endMin }];
};

module.exports = {
  parseTimeToMinutes,
  isBranchOpenNow,
  getScheduleWindowsForDate,
};
