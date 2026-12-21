/**
 * App Branches Service
 *
 * getBranches  — list all open branches with optional distance sort
 * getBranch    — single branch detail with tables
 */

const ApiError = require("../../utils/ApiError");

// Helper functions to parse and calculate dynamic isOpen and hours status
const parseTimeToMinutes = (tStr) => {
  if (!tStr) return 0;
  const parts = tStr.trim().split(" ");
  let [h, m] = parts[0].split(":").map(Number);
  if (isNaN(h)) h = 0;
  if (isNaN(m)) m = 0;
  if (parts[1]) {
    const period = parts[1].toUpperCase();
    if (period === "PM" && h < 12) h += 12;
    if (period === "AM" && h === 12) h = 0;
  }
  return h * 60 + m;
};

const checkIsOpen = (branch) => {
  if (branch.isOpen === false) return false;
  if (!branch.openingTime || !branch.closingTime) return true;

  const openMin = parseTimeToMinutes(branch.openingTime);
  const closeMin = parseTimeToMinutes(branch.closingTime);

  if (openMin === closeMin) return true;

  const now = new Date();
  const saudiTimeStr = now.toLocaleTimeString("en-US", { timeZone: branch.timezone || "Asia/Riyadh", hour12: false });
  const [hStr, mStr] = saudiTimeStr.split(":");
  const nowMin = parseInt(hStr, 10) * 60 + parseInt(mStr, 10);

  if (openMin < closeMin) {
    return nowMin >= openMin && nowMin < closeMin;
  } else {
    return nowMin >= openMin || nowMin < closeMin;
  }
};

const formatBranchHours = (branch) => {
  if (branch.openingTime && branch.closingTime) {
    return `${branch.openingTime} - ${branch.closingTime}`;
  }
  return branch.hours || "08:00 AM - 11:00 PM";
};

// ─── getBranches ──────────────────────────────────────────────────────────────

const getBranches = async (db) => {
  const branches = await db.branch.findMany({
    where: {
      ordersEnabled: true,
    },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      nameAr: true,
      address: true,
      city: true,
      phone: true,
      lat: true,
      lng: true,
      isOpen: true,
      hours: true,
      openingTime: true,
      closingTime: true,
      timezone: true,
      rating: true,
      ratingCount: true,
      imageUrl: true,
      menuBannerUrl: true,
      tablesEnabled: true,
      qrEnabled: true,
      appServiEnabled: true,
      customOrderTypes: {
        where: { isActive: true },
        select: { id: true, name: true, nameAr: true, description: true, descriptionAr: true },
      },
    },
  });

  let extraMap = new Map();
  try {
    const extraRows = await db.$queryRawUnsafe('SELECT "id", "prepExtraTime" FROM "Branch"');
    extraMap = new Map(extraRows.map(r => [r.id, r.prepExtraTime]));
  } catch (e) {}

  return branches.map(b => ({
    ...b,
    prepExtraTime: Number(extraMap.get(b.id)) || Number(b.prepExtraTime) || 0,
    isOpen: checkIsOpen(b),
    hours: formatBranchHours(b),
  }));
};

// ─── getBranch ────────────────────────────────────────────────────────────────

const getBranch = async (db, branchId) => {
  const branch = await db.branch.findUnique({
    where: { id: branchId },
    include: {
      tables: {
        where: { isActive: true },
        select: { id: true, label: true, labelAr: true, seats: true, zone: true, zoneAr: true, qrCode: true, isActive: true, status: true, expiresAt: true },
      },
      customOrderTypes: {
        where: { isActive: true },
        select: { id: true, name: true, nameAr: true, description: true, descriptionAr: true },
      },
      qrCashiers: {
        select: { id: true, name: true, isActive: true },
      },
    },
  });
  if (!branch) throw new ApiError(404, "Branch not found");

  let prepExtraTime = Number(branch.prepExtraTime) || 0;
  try {
    const [extraRow] = await db.$queryRawUnsafe('SELECT "prepExtraTime" FROM "Branch" WHERE "id" = $1', branchId);
    if (extraRow && extraRow.prepExtraTime !== undefined) {
      prepExtraTime = Number(extraRow.prepExtraTime) || 0;
    }
  } catch (e) {}
  
  // Fetch active discounts that apply to this branch
  let activeDiscounts = [];
  try {
    const allDiscounts = await db.discount.findMany({
      where: { isActive: true },
      orderBy: { createdAt: "desc" },
    });
    let extraFeaturesMap = new Map();
    try {
      const extraRows = await db.$queryRawUnsafe('SELECT "id", "applicableFeatures" FROM "Discount"');
      extraFeaturesMap = new Map(extraRows.map(r => [r.id, r.applicableFeatures]));
    } catch (e) {}

    const now = new Date();
    activeDiscounts = allDiscounts.filter(d => {
      if (Array.isArray(d.locations) && d.locations.length > 0) {
        if (!d.locations.includes(branchId)) return false;
      }
      if (d.hasDateRange) {
        if (d.startDate && new Date(d.startDate) > now) return false;
        if (d.endDate && new Date(d.endDate) < now) return false;
      }
      const extraFeat = extraFeaturesMap.get(d.id);
      d.applicableFeatures = Array.isArray(extraFeat)
        ? extraFeat
        : (Array.isArray(d.applicableFeatures) ? d.applicableFeatures : ["servi_app", "qr_table", "qr_cashier", "pos"]);
      return true;
    });
  } catch (err) {
    console.error("Failed to fetch branch discounts:", err.message);
  }

  // Fetch active branch pager device if available
  let pagerDevice = null;
  try {
    const pagers = await db.$queryRawUnsafe(`
      SELECT id, name, "nameAr", "deviceKey", "isActive"
      FROM "PagerDevice"
      WHERE "branchId" = $1 AND "isActive" = true
      ORDER BY "createdAt" ASC
      LIMIT 1
    `, branchId).catch(() => []);
    if (pagers && pagers.length > 0) {
      pagerDevice = pagers[0];
    }
  } catch (e) {}

  return {
    ...branch,
    prepExtraTime,
    nameAr: branch.nameAr || null,
    isOpen: checkIsOpen(branch),
    hours: formatBranchHours(branch),
    discounts: activeDiscounts,
    pager: pagerDevice,
    pagerId: pagerDevice?.id || null,
  };
};

const getBranchDiscounts = async (db, branchId) => {
  const branchData = await getBranch(db, branchId);
  return branchData.discounts || [];
};

// ─── getBranchScheduleSlots ────────────────────────────────────────────────────

const getBranchScheduleSlots = async (db, branchId, dateStr, durationMin = 60, tableId = null) => {
  const duration = parseInt(durationMin, 10) || 60;
  const branch = await db.branch.findUnique({
    where: { id: branchId },
    select: { hours: true, openingTime: true, closingTime: true, weeklySchedule: true }
  });

  // Try to parse business hours
  let startHour = 9;
  let startMinute = 0;
  let endHour = 21;
  let endMinute = 0;

  if (branch?.openingTime && branch?.closingTime) {
    const parseTime = (tStr) => {
      const parts = tStr.trim().split(" ");
      let [h, m] = parts[0].split(":").map(Number);
      if (isNaN(h)) h = 0;
      if (isNaN(m)) m = 0;
      if (parts[1]) {
        const period = parts[1].toUpperCase();
        if (period === "PM" && h < 12) h += 12;
        if (period === "AM" && h === 12) h = 0;
      }
      return { hour: h, minute: m };
    };

    const start = parseTime(branch.openingTime);
    const end = parseTime(branch.closingTime);
    startHour = start.hour;
    startMinute = start.minute;
    endHour = end.hour;
    endMinute = end.minute;
  } else if (branch?.hours) {
    const match = branch.hours.match(/(\d+)(?::(\d+))?\s*(am|pm)?\s*-\s*(\d+)(?::(\d+))?\s*(am|pm)?/i);
    if (match) {
      let sh = parseInt(match[1]);
      let sm = match[2] ? parseInt(match[2]) : 0;
      let eh = parseInt(match[4]);
      let em = match[5] ? parseInt(match[5]) : 0;
      const samSuffix = (match[3] || "").toLowerCase();
      const eamSuffix = (match[6] || "").toLowerCase();
      if (samSuffix === "pm" && sh !== 12) sh += 12;
      if (samSuffix === "am" && sh === 12) sh = 0;
      if (eamSuffix === "pm" && eh !== 12) eh += 12;
      if (eamSuffix === "am" && eh === 12) eh = 0;
      startHour = sh;
      startMinute = sm;
      endHour = eh;
      endMinute = em;
    }
  }

  // Check active waiters with schedules on this branch
  const targetDate = dateStr || new Date().toISOString().split("T")[0];
  const dayOfWeek = new Date(`${targetDate}T12:00:00`).getDay();
  const scheduledWaiters = await db.user.findMany({
    where: {
      branchId,
      isActive: true,
      role: "WAITER",
      schedules: { some: {} },
    },
    include: {
      schedules: { where: { dayOfWeek } },
    },
  });

  const toMin = (tStr) => {
    if (!tStr) return null;
    const [h, m] = String(tStr).split(":").map(Number);
    return Number.isNaN(h) ? null : h * 60 + (Number.isNaN(m) ? 0 : m);
  };

  const isWithinActiveWaiterShift = (slotStartMin) => {
    if (scheduledWaiters.length === 0) return true; // No waiter shifts configured -> use branch hours
    const slotEndMin = slotStartMin + duration;
    return scheduledWaiters.some((w) =>
      (w.schedules || []).some((s) => {
        const sStart = toMin(s.startTime);
        const sEnd = toMin(s.endTime);
        if (sStart === null || sEnd === null) return false;
        if (slotStartMin < sStart || slotEndMin > sEnd) return false;
        if (s.breakStartTime && s.breakEndTime) {
          const bStart = toMin(s.breakStartTime);
          const bEnd = toMin(s.breakEndTime);
          if (bStart !== null && bEnd !== null && slotStartMin < bEnd && slotEndMin > bStart) {
            return false;
          }
        }
        return true;
      })
    );
  };

  // Generate time slot strings every durationMin minutes across all day windows
  const { getScheduleWindowsForDate } = require("../../shared/branchHours");
  const windows = getScheduleWindowsForDate(branch, targetDate);
  const slots = [];
  const seenSlots = new Set();

  for (const win of windows) {
    const totalMinutesDiff = win.endMin - win.startMin;
    for (let offset = 0; offset < totalMinutesDiff; offset += duration) {
      const totalMin = win.startMin + offset;
      const modMin = totalMin % (24 * 60);
      if (!isWithinActiveWaiterShift(modMin)) continue;
      const h = Math.floor(modMin / 60);
      const m = totalMin % 60;
      const timeStr = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
      if (!seenSlots.has(timeStr)) {
        seenSlots.add(timeStr);
        slots.push(timeStr);
      }
    }
  }

  // Count existing PENDING/IN_PROGRESS orders booked at each slot on this date
  const existingOrders = await db.order.findMany({
    where: {
      branchId,
      selectedSlotDate: targetDate,
      selectedSlot: { not: null },
      status: { notIn: ["CANCELLED", "REFUNDED"] }
    },
    select: { selectedSlot: true, tableId: true }
  });

  const bookedCounts = {};
  const tableBookedSlots = new Set();
  for (const o of existingOrders) {
    if (o.selectedSlot) {
      bookedCounts[o.selectedSlot] = (bookedCounts[o.selectedSlot] || 0) + 1;
      if (tableId && o.tableId === tableId) {
        tableBookedSlots.add(o.selectedSlot);
      }
    }
  }

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const currentMinToday = now.getHours() * 60 + now.getMinutes();
  const isToday = targetDate === todayStr;

  const MAX_PER_SLOT = 3; // configurable capacity per time slot

  return {
    date: targetDate,
    slotDuration: duration,
    slots: slots.map(time => {
      const [h, m] = time.split(":").map(Number);
      const slotMin = h * 60 + m;
      const isPast = isToday && slotMin <= currentMinToday;
      const isTableBooked = tableId ? tableBookedSlots.has(time) : false;
      const isBranchFull = (bookedCounts[time] || 0) >= MAX_PER_SLOT;
      const available = !isPast && !isTableBooked && !isBranchFull;

      return {
        time,
        available,
        isPast,
        isTableBooked,
        bookedCount: bookedCounts[time] || 0
      };
    })
  };
};

const getBranchStaff = async (db, branchId, customerId = null) => {
  const dbStaff = await db.user.findMany({
    where: {
      branchId,
      isActive: true,
      role: { in: ["BRANCH_MANAGER", "CASHIER", "WAITER", "KITCHEN", "CUSTOM"] }
    },
    select: {
      id: true,
      name: true,
      nameAr: true,
      role: true,
      customRole: true,
      designationAr: true,
      title: true,
      languages: true,
      rating: true,
      ratingCount: true,
      avatarUrl: true,
      schedules: {
        select: {
          dayOfWeek: true,
          startTime: true,
          endTime: true
        }
      }
    }
  });

  if (dbStaff.length === 0) {
    return [];
  }

  // Check which staff have actual schedule entries in the staffSchedule table
  const scheduleEntries = await db.staffSchedule.findMany({
    where: { userId: { in: dbStaff.map(s => s.id) } },
    select: { userId: true }
  });
  const scheduledStaffIds = new Set(scheduleEntries.map(e => e.userId));
  const activeStaff = dbStaff.filter(staff => scheduledStaffIds.has(staff.id));
  const staffIds = activeStaff.map(s => s.id);

  // Aggregate recent completed bookings, clients, reviews, workPhotos, and customer's lastVisit
  const [completedOrders, customerOrders] = staffIds.length
    ? await Promise.all([
        db.order.findMany({
          where: {
            branchId,
            status: "COMPLETED",
            OR: [
              { staffId: { in: staffIds } },
              { items: { some: { staffId: { in: staffIds } } } },
            ],
          },
          orderBy: { createdAt: "desc" },
          take: 300,
          select: {
            id: true,
            staffId: true,
            customerId: true,
            rating: true,
            staffRating: true,
            comment: true,
            staffComment: true,
            reviewPhotos: true,
            reviewReply: true,
            hiddenReviewPhotos: true,
            reviewed: true,
            selectedSlotDate: true,
            createdAt: true,
            items: { select: { staffId: true } },
          },
        }),
        customerId
          ? db.order.findMany({
              where: {
                branchId,
                status: "COMPLETED",
                customerId,
                OR: [
                  { staffId: { in: staffIds } },
                  { items: { some: { staffId: { in: staffIds } } } },
                ],
              },
              orderBy: { createdAt: "desc" },
              take: 50,
              select: {
                staffId: true,
                createdAt: true,
                items: { select: { staffId: true } },
              },
            })
          : Promise.resolve([]),
      ])
    : [[], []];

  // Index orders by staffId in O(orders) instead of O(staff * orders)
  const ordersByStaff = new Map(staffIds.map(id => [id, []]));
  const reviewedCustomerIds = new Set();
  for (const o of completedOrders) {
    const matched = new Set();
    if (o.staffId && ordersByStaff.has(o.staffId)) matched.add(o.staffId);
    for (const it of o.items || []) {
      if (it.staffId && ordersByStaff.has(it.staffId)) matched.add(it.staffId);
    }
    for (const sid of matched) {
      ordersByStaff.get(sid).push(o);
    }
    if (o.customerId && (o.reviewed || o.staffRating != null || o.rating != null)) {
      reviewedCustomerIds.add(o.customerId);
    }
  }

  // Index customer's latest visit per staff
  const lastVisitByStaff = new Map();
  for (const o of customerOrders) {
    if (o.staffId && !lastVisitByStaff.has(o.staffId)) {
      lastVisitByStaff.set(o.staffId, o.createdAt);
    }
    for (const it of o.items || []) {
      if (it.staffId && !lastVisitByStaff.has(it.staffId)) {
        lastVisitByStaff.set(it.staffId, o.createdAt);
      }
    }
  }

  const customerMap = new Map();
  if (reviewedCustomerIds.size > 0) {
    try {
      const users = await mainPrisma.appUser.findMany({
        where: { id: { in: Array.from(reviewedCustomerIds) } },
        select: { id: true, name: true },
      });
      users.forEach(u => customerMap.set(u.id, u.name || "Customer"));
    } catch (_) {}
  }

  return activeStaff.map(staff => {
    const staffOrders = ordersByStaff.get(staff.id) || [];
    const uniqueClients = new Set(staffOrders.map(o => o.customerId).filter(Boolean));
    const reviewedOrders = staffOrders.filter(
      o => o.reviewed || o.staffRating != null || o.rating != null
    );

    const lastVisitAt = lastVisitByStaff.get(staff.id) || null;

    const reviewList = [];
    const workPhotos = [];

    for (const o of reviewedOrders) {
      const stars = o.staffRating ?? o.rating ?? 5;
      const text = o.staffComment ?? o.comment ?? "";
      const dateIso = (o.createdAt instanceof Date ? o.createdAt : new Date(o.createdAt)).toISOString();
      const name = customerMap.get(o.customerId) || "Customer";
      const hidden = new Set(Array.isArray(o.hiddenReviewPhotos) ? o.hiddenReviewPhotos : []);
      const photos = Array.isArray(o.reviewPhotos)
        ? o.reviewPhotos.filter(p => typeof p === "string" && !hidden.has(p))
        : [];

      if (reviewList.length < 50) {
        reviewList.push({
          id: o.id,
          name,
          stars,
          text,
          date: dateIso,
          ...(photos.length ? { photos } : {}),
          ...(o.reviewReply ? { reply: o.reviewReply } : {}),
        });
      }

      if (workPhotos.length < 40) {
        for (const ph of photos) {
          workPhotos.push({
            photo: ph,
            name,
            stars,
            date: dateIso,
            ...(text ? { text } : {}),
          });
          if (workPhotos.length >= 40) break;
        }
      }
    }

    const avgRating = reviewedOrders.length > 0
      ? Math.round((reviewedOrders.reduce((sum, o) => sum + (o.staffRating ?? o.rating ?? 5), 0) / reviewedOrders.length) * 10) / 10
      : (staff.rating !== null && staff.rating !== undefined ? staff.rating : 5.0);

    const resolvedTitle = staff.title || (staff.customRole || staff.designationAr
      ? { en: staff.customRole || staff.role, ar: staff.designationAr || staff.customRole || staff.role }
      : undefined);

    return {
      ...staff,
      hasSchedule: true,
      title: resolvedTitle,
      languages: Array.isArray(staff.languages) ? staff.languages : [],
      rating: avgRating,
      reviews: reviewedOrders.length || staff.ratingCount || 0,
      completed: staffOrders.length,
      clients: uniqueClients.size,
      reviewList,
      workPhotos,
      lastVisit: lastVisitAt
        ? (lastVisitAt instanceof Date ? lastVisitAt.toISOString() : String(lastVisitAt))
        : null,
    };
  });
};

const getStaffSlots = async (db, staffId, dateStr, durationStr, includePast = false, clientMinutes = undefined) => {
  const duration = parseInt(durationStr, 10) || 15;

  // Clean local day-of-week parsing (avoid UTC shift bugs)
  let dayOfWeek;
  if (dateStr) {
    const parts = dateStr.split("-").map(Number);
    if (parts.length === 3) {
      dayOfWeek = new Date(parts[0], parts[1] - 1, parts[2]).getDay();
    } else {
      dayOfWeek = new Date(dateStr).getDay();
    }
  } else {
    dayOfWeek = new Date().getDay();
  }

  // Look for all staffSchedule entries for this staff member on this day of week
  const [schedules, staffUser] = await Promise.all([
    db.staffSchedule.findMany({
      where: { userId: staffId, dayOfWeek },
      orderBy: { startTime: 'asc' }
    }),
    db.user.findUnique({
      where: { id: staffId },
      select: { bufferTime: true }
    })
  ]);

  // If no schedule exists for this day of week, return 0 slots
  if (!schedules || schedules.length === 0) {
    return [];
  }

  const staffBuffer = (staffUser && staffUser.bufferTime) ? Number(staffUser.bufferTime) : 0;

  const targetDateStr = dateStr || new Date().toISOString().split("T")[0];

  const parseTime = (t) => {
    if (!t) return 0;
    const str = String(t).trim();
    if (str.includes(" ")) {
      const parts = str.split(" ");
      let [h, m] = (parts[0] || "0:0").split(":").map(Number);
      if (isNaN(h)) h = 0;
      if (isNaN(m)) m = 0;
      const period = (parts[1] || "").toUpperCase();
      if (period === "PM" && h < 12) h += 12;
      if (period === "AM" && h === 12) h = 0;
      return h * 60 + m;
    }
    const [h, m] = str.split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  };

  const formatTime = (min) => {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  };

  // Fetch booked orders for this staff member and date from both Order and OrderItem
  const [scheduledOrders, scheduledItems] = await Promise.all([
    db.order.findMany({
      where: {
        staffId: staffId,
        selectedSlotDate: targetDateStr,
        status: {
          notIn: ["CANCELLED", "REFUNDED"]
        }
      },
      select: {
        selectedSlot: true,
        items: {
          select: {
            menuItem: {
              select: { prepTime: true }
            }
          }
        }
      }
    }),
    db.orderItem.findMany({
      where: {
        staffId: staffId,
        selectedSlotDate: targetDateStr,
        order: {
          status: {
            notIn: ["CANCELLED", "REFUNDED"]
          }
        }
      },
      select: {
        selectedSlot: true,
        menuItem: {
          select: { prepTime: true }
        }
      }
    })
  ]);

  // Build a list of busy intervals [{ start, end }] in minutes (extended with staff buffer time)
  const busyIntervals = [];

  for (const o of scheduledOrders) {
    if (!o.selectedSlot) continue;
    const bStart = parseTime(o.selectedSlot);
    let bDur = 15;
    if (o.items && o.items.length > 0) {
      const maxPrep = Math.max(...o.items.map(it => it.menuItem?.prepTime || 15));
      if (maxPrep > 0) bDur = maxPrep;
    }
    busyIntervals.push({ start: bStart, end: bStart + bDur + staffBuffer });
  }

  for (const item of scheduledItems) {
    if (!item.selectedSlot) continue;
    const bStart = parseTime(item.selectedSlot);
    const bDur = Math.max(15, item.menuItem?.prepTime || 15);
    busyIntervals.push({ start: bStart, end: bStart + bDur + staffBuffer });
  }

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const isToday = targetDateStr === todayStr;
  const currentMinutes = clientMinutes !== undefined ? clientMinutes : (now.getHours() * 60 + now.getMinutes());

  const slots = [];
  const seenTimes = new Set();

  for (const sch of schedules) {
    const shiftStart = parseTime(sch.startTime);
    const shiftEnd = parseTime(sch.endTime);
    const hasBreak = Boolean(sch.breakStartTime && sch.breakEndTime);
    const breakStart = hasBreak ? parseTime(sch.breakStartTime) : 0;
    const breakEnd = hasBreak ? parseTime(sch.breakEndTime) : 0;

    let curr = shiftStart;
    while (curr + duration <= shiftEnd) {
      const slotTime = formatTime(curr);
      const slotStartMin = curr;
      const slotEndMin = curr + duration;

      const isPast = isToday && slotStartMin <= currentMinutes;

      // Check if candidate slot interval [slotStartMin, slotEndMin] overlaps with break time
      const hasBreakConflict = hasBreak && breakEnd > breakStart && (slotStartMin < breakEnd && slotEndMin > breakStart);

      // Find any busy booking (+buffer) overlapping [slotStartMin, slotEndMin]
      const overlappingBusy = busyIntervals.filter(
        b => slotStartMin < b.end && slotEndMin > b.start
      );
      const hasConflict = hasBreakConflict || overlappingBusy.length > 0;

      if (!seenTimes.has(slotTime)) {
        seenTimes.add(slotTime);
        slots.push({
          time: slotTime,
          isPast,
          available: (includePast ? true : !isPast) && !hasConflict
        });
      }

      if (hasConflict) {
        // Advance past the blocking break/booking so buffer-adjusted slots (e.g. 09:35) remain bookable
        const blockingEnd = Math.max(
          hasBreakConflict ? breakEnd : 0,
          ...overlappingBusy.map(b => b.end)
        );
        curr = blockingEnd > curr ? blockingEnd : curr + duration;
      } else {
        curr += duration;
      }
    }
  }

  return slots;
};

module.exports = { getBranches, getBranch, getBranchStaff, getStaffSlots, getBranchScheduleSlots, getBranchDiscounts };
