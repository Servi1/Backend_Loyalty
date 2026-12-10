const path = require("path");
const ExcelJS = require("exceljs");

async function generateTemplate() {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Servi Bulk Seeder";
  wb.created = new Date();

  const headerStyle = {
    font: { bold: true, color: { argb: "FFFFFFFF" }, size: 11 },
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF4F46E5" } },
    alignment: { vertical: "middle", horizontal: "left" },
    border: {
      bottom: { style: "thin", color: { argb: "FFD1D5DB" } },
    },
  };

  const addSheet = (name, columns, rows) => {
    const ws = wb.addWorksheet(name, {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    ws.columns = columns.map((c) => ({
      header: c.header,
      key: c.key,
      width: c.width || Math.max(c.header.length + 6, 18),
    }));

    const headerRow = ws.getRow(1);
    headerRow.height = 24;
    headerRow.eachCell((cell) => {
      cell.font = headerStyle.font;
      cell.fill = headerStyle.fill;
      cell.alignment = headerStyle.alignment;
      cell.border = headerStyle.border;
    });

    for (const r of rows) {
      ws.addRow(r);
    }

    return ws;
  };

  // 0. Guide Sheet
  addSheet(
    "Guide",
    [
      { header: "Sheet", key: "sheet", width: 20 },
      { header: "Purpose", key: "purpose", width: 45 },
      { header: "Required Columns / Notes", key: "notes", width: 75 },
    ],
    [
      {
        sheet: "Tenants",
        purpose: "Brands / Tenants (Main DB + auto-provisions Tenant DB)",
        notes: "Required: name, slug (unique lowercase), category (e.g. Restaurant, Spa), logoUrl, branchCoverUrl, adminEmail, adminPassword. Paste any https://... or /uploads/... URL.",
      },
      {
        sheet: "LocationGroups",
        purpose: "Branch groupings per tenant",
        notes: "Links via tenantSlug. Required: tenantSlug, name.",
      },
      {
        sheet: "Branches",
        purpose: "Physical locations for each tenant",
        notes: "Links via tenantSlug (and optional locationGroupName). Required: tenantSlug, name, coverImageUrl (or uses tenant branchCoverUrl).",
      },
      {
        sheet: "OrderTypes",
        purpose: "Order / service types per tenant (Dine In, Takeaway, Delivery, Scheduled, etc.)",
        notes: "Links via tenantSlug. branchNames: ALL or comma-separated branch names. Also linkable from MenuItems.orderTypeNames.",
      },
      {
        sheet: "Staff",
        purpose: "Staff users, managers, buffer time & assigned specialties per branch",
        notes: "Valid roles: BRAND_MANAGER, BRANCH_MANAGER, CASHIER, WAITER, KITCHEN, WAREHOUSE_MANAGER, CUSTOM. bufferTime in minutes. specialtyItemNames: comma-separated MenuItem names or ALL.",
      },
      {
        sheet: "StaffSchedules",
        purpose: "Weekly working hours, break times & buffer time per staff member",
        notes: "Links via tenantSlug + staffEmail. dayOfWeek: 0=Sun..6=Sat (or comma-separated like 0,1,2,3,4 or Sun,Mon,Tue). startTime/endTime in HH:mm (e.g. 09:00, 17:00).",
      },
      {
        sheet: "MenuCategories",
        purpose: "Menu / Service categories per tenant",
        notes: "Required: tenantSlug, name. Optional: nameAr, order, imageUrl.",
      },
      {
        sheet: "MenuItems",
        purpose: "Menu items / Spa services per category",
        notes: "Links via tenantSlug + categoryName. branchNames: comma-separated branch names or ALL. Paste imageUrl. modifiersJson is optional JSON array.",
      },
      {
        sheet: "PosDevices",
        purpose: "POS terminals per branch",
        notes: "deviceKey (8-digit) is auto-generated if left blank.",
      },
      {
        sheet: "PagerDevices",
        purpose: "Pager / queue devices per branch",
        notes: "deviceKey (8-digit) is auto-generated if left blank.",
      },
      {
        sheet: "QrCashiers",
        purpose: "QR Cashier counters per branch",
        notes: "qrCode is auto-generated if left blank.",
      },
      {
        sheet: "QrTables",
        purpose: "QR Tables / Spa Rooms per branch",
        notes: "qrCode is auto-generated if left blank. status defaults to 'free'.",
      },
      {
        sheet: "LoyaltyConfig",
        purpose: "Points loyalty settings & associated menu items per tenant",
        notes: "Set loyaltyEarnMode ('spend' or 'item'), earnRate, redeemRate, earnEligibleItemNames (ALL or comma-separated item names), redeemEligibleItemNames, and itemPointsRules (e.g. Item A:25, Item B:10).",
      },
      {
        sheet: "LoyaltyTiers",
        purpose: "Optional custom tier thresholds & daily redemption caps per tenant",
        notes: "Links via tenantSlug. If omitted for a tenant, default Starter/Bronze/Silver/Gold/Platinum tiers are used.",
      },
      {
        sheet: "StampPrograms",
        purpose: "Stamp card settings, reward messages & associated menu items per tenant",
        notes: "Links via tenantSlug. Configure requiredStamps, rewardTextEn/rewardTextAr messages, card colors, eligibleItemNames (ALL or comma-separated), and rewardItemName.",
      },
      {
        sheet: "IMAGE URLS",
        purpose: "How to provide images in Excel",
        notes: "Simply paste any public https://... image URL (or /uploads/... path). By default, seedFromExcel.js downloads https:// URLs and uploads them to your upload server (test2-api.intgservi.com or localhost:5001). Pass --direct-urls to save external URLs as-is.",
      },
    ]
  );

  // 1. Tenants
  addSheet(
    "Tenants",
    [
      { header: "name", key: "name", width: 22 },
      { header: "nameAr", key: "nameAr", width: 22 },
      { header: "slug", key: "slug", width: 20 },
      { header: "category", key: "category", width: 16 },
      { header: "contactEmail", key: "contactEmail", width: 26 },
      { header: "phone", key: "phone", width: 18 },
      { header: "city", key: "city", width: 15 },
      { header: "country", key: "country", width: 15 },
      { header: "timezone", key: "timezone", width: 16 },
      { header: "currency", key: "currency", width: 10 },
      { header: "vatPercentage", key: "vatPercentage", width: 14 },
      { header: "primaryColor", key: "primaryColor", width: 14 },
      { header: "accentColor", key: "accentColor", width: 14 },
      { header: "adminEmail", key: "adminEmail", width: 26 },
      { header: "adminPassword", key: "adminPassword", width: 16 },
      { header: "logoUrl", key: "logoUrl", width: 42 },
      { header: "branchCoverUrl", key: "branchCoverUrl", width: 42 },
      { header: "bannerUrl", key: "bannerUrl", width: 42 },
      { header: "subAppServi", key: "subAppServi", width: 12 },
      { header: "subPos", key: "subPos", width: 10 },
      { header: "posQuantity", key: "posQuantity", width: 12 },
      { header: "subPager", key: "subPager", width: 10 },
      { header: "pagerQuantity", key: "pagerQuantity", width: 14 },
      { header: "subQrTable", key: "subQrTable", width: 12 },
      { header: "qrTableQuantity", key: "qrTableQuantity", width: 15 },
      { header: "subQrCashier", key: "subQrCashier", width: 13 },
      { header: "qrCashierQuantity", key: "qrCashierQuantity", width: 17 },
      { header: "branchLimit", key: "branchLimit", width: 12 },
    ],
    [
      {
        name: "Al Nakheel Grill",
        nameAr: "مشويات النخيل",
        slug: "al-nakheel-grill",
        category: "Restaurant",
        contactEmail: "info@alnakheel.demo",
        phone: "+966501112233",
        city: "Riyadh",
        country: "Saudi Arabia",
        timezone: "Asia/Riyadh",
        currency: "SAR",
        vatPercentage: 15,
        primaryColor: "#B91C1C",
        accentColor: "#F59E0B",
        adminEmail: "admin@alnakheel.demo",
        adminPassword: "DemoPassword123!",
        logoUrl: "https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=400",
        branchCoverUrl: "https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200",
        bannerUrl: "https://images.unsplash.com/photo-1504674900247-0877df9cc836?w=1200",
        subAppServi: true,
        subPos: true,
        posQuantity: 4,
        subPager: true,
        pagerQuantity: 4,
        subQrTable: true,
        qrTableQuantity: 10,
        subQrCashier: true,
        qrCashierQuantity: 4,
        branchLimit: 5,
      },
      {
        name: "Serenity Wellness Spa",
        nameAr: "سبا سيرينيتي",
        slug: "serenity-spa",
        category: "Spa",
        contactEmail: "hello@serenityspa.demo",
        phone: "+966504445566",
        city: "Jeddah",
        country: "Saudi Arabia",
        timezone: "Asia/Riyadh",
        currency: "SAR",
        vatPercentage: 15,
        primaryColor: "#0F766E",
        accentColor: "#D97706",
        adminEmail: "admin@serenityspa.demo",
        adminPassword: "DemoPassword123!",
        logoUrl: "https://images.unsplash.com/photo-1540555700478-4be289fbecef?w=400",
        branchCoverUrl: "https://images.unsplash.com/photo-1544161515-4ab6ce6db874?w=1200",
        bannerUrl: "https://images.unsplash.com/photo-1519823551278-64ac92734fb1?w=1200",
        subAppServi: true,
        subPos: true,
        posQuantity: 2,
        subPager: true,
        pagerQuantity: 2,
        subQrTable: true,
        qrTableQuantity: 5,
        subQrCashier: true,
        qrCashierQuantity: 2,
        branchLimit: 3,
      },
    ]
  );

  // 2. LocationGroups
  addSheet(
    "LocationGroups",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "name", key: "name", width: 24 },
      { header: "nameAr", key: "nameAr", width: 24 },
    ],
    [
      { tenantSlug: "al-nakheel-grill", name: "Central Riyadh", nameAr: "وسط الرياض" },
      { tenantSlug: "serenity-spa", name: "Jeddah Waterfront", nameAr: "واجهة جدة" },
    ]
  );

  // 3. Branches
  addSheet(
    "Branches",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "name", key: "name", width: 26 },
      { header: "nameAr", key: "nameAr", width: 26 },
      { header: "locationGroupName", key: "locationGroupName", width: 22 },
      { header: "city", key: "city", width: 15 },
      { header: "address", key: "address", width: 32 },
      { header: "phone", key: "phone", width: 18 },
      { header: "email", key: "email", width: 26 },
      { header: "openingTime", key: "openingTime", width: 14 },
      { header: "closingTime", key: "closingTime", width: 14 },
      { header: "hours", key: "hours", width: 16 },
      { header: "lat", key: "lat", width: 12 },
      { header: "lng", key: "lng", width: 12 },
      { header: "imageUrl", key: "imageUrl", width: 42 },
      { header: "isOpen", key: "isOpen", width: 10 },
      { header: "posEnabled", key: "posEnabled", width: 12 },
      { header: "pagerEnabled", key: "pagerEnabled", width: 13 },
      { header: "qrEnabled", key: "qrEnabled", width: 11 },
      { header: "tablesEnabled", key: "tablesEnabled", width: 14 },
    ],
    [
      {
        tenantSlug: "al-nakheel-grill",
        name: "Olaya Flagship",
        nameAr: "فرع العليا الرئيسي",
        locationGroupName: "Central Riyadh",
        city: "Riyadh",
        address: "Prince Sultan Rd, Al Olaya, Riyadh",
        phone: "+966501112201",
        email: "olaya@alnakheel.demo",
        openingTime: "12:00 PM",
        closingTime: "12:00 AM",
        hours: "12pm - 12am",
        lat: 24.7136,
        lng: 46.6753,
        imageUrl: "https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200",
        isOpen: true,
        posEnabled: true,
        pagerEnabled: true,
        qrEnabled: true,
        tablesEnabled: true,
      },
      {
        tenantSlug: "al-nakheel-grill",
        name: "Tahlia Branch",
        nameAr: "فرع التحلية",
        locationGroupName: "Central Riyadh",
        city: "Riyadh",
        address: "Tahlia St, Al Sulaimaniyah, Riyadh",
        phone: "+966501112202",
        email: "tahlia@alnakheel.demo",
        openingTime: "01:00 PM",
        closingTime: "01:00 AM",
        hours: "1pm - 1am",
        lat: 24.6995,
        lng: 46.6889,
        imageUrl: "https://images.unsplash.com/photo-1552566626-52f8b828add9?w=1200",
        isOpen: true,
        posEnabled: true,
        pagerEnabled: true,
        qrEnabled: true,
        tablesEnabled: true,
      },
      {
        tenantSlug: "serenity-spa",
        name: "Corniche Sanctuary",
        nameAr: "فرع الكورنيش",
        locationGroupName: "Jeddah Waterfront",
        city: "Jeddah",
        address: "Al Kurnaysh Rd, Ash Shati, Jeddah",
        phone: "+966504445501",
        email: "corniche@serenityspa.demo",
        openingTime: "10:00 AM",
        closingTime: "10:00 PM",
        hours: "10am - 10pm",
        lat: 21.6021,
        lng: 39.1103,
        imageUrl: "https://images.unsplash.com/photo-1544161515-4ab6ce6db874?w=1200",
        isOpen: true,
        posEnabled: true,
        pagerEnabled: true,
        qrEnabled: true,
        tablesEnabled: true,
      },
    ]
  );

  // 4. Staff
  addSheet(
    "Staff",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "branchName", key: "branchName", width: 22 },
      { header: "name", key: "name", width: 22 },
      { header: "nameAr", key: "nameAr", width: 22 },
      { header: "designationAr", key: "designationAr", width: 18 },
      { header: "email", key: "email", width: 28 },
      { header: "phone", key: "phone", width: 18 },
      { header: "password", key: "password", width: 16 },
      { header: "pinCode", key: "pinCode", width: 10 },
      { header: "role", key: "role", width: 18 },
      { header: "bufferTime", key: "bufferTime", width: 12 },
      { header: "specialtyItemNames", key: "specialtyItemNames", width: 36 },
      { header: "avatarUrl", key: "avatarUrl", width: 42 },
      { header: "isActive", key: "isActive", width: 10 },
    ],
    [
      {
        tenantSlug: "al-nakheel-grill",
        branchName: "Olaya Flagship",
        name: "Tariq Al-Mansour",
        nameAr: "طارق المنصور",
        designationAr: "مدير الفرع",
        email: "tariq@alnakheel.demo",
        phone: "+966550001001",
        password: "StaffPassword123!",
        pinCode: "1111",
        role: "BRANCH_MANAGER",
        bufferTime: 0,
        specialtyItemNames: "",
        avatarUrl: "",
        isActive: true,
      },
      {
        tenantSlug: "al-nakheel-grill",
        branchName: "Olaya Flagship",
        name: "Omar Hassan",
        nameAr: "عمر حسن",
        designationAr: "كاشير",
        email: "omar@alnakheel.demo",
        phone: "+966550001002",
        password: "StaffPassword123!",
        pinCode: "2222",
        role: "CASHIER",
        bufferTime: 0,
        specialtyItemNames: "",
        avatarUrl: "",
        isActive: true,
      },
      {
        tenantSlug: "al-nakheel-grill",
        branchName: "Tahlia Branch",
        name: "Khalid Nasser",
        nameAr: "خالد ناصر",
        designationAr: "كاشير",
        email: "khalid@alnakheel.demo",
        phone: "+966550001003",
        password: "StaffPassword123!",
        pinCode: "3333",
        role: "CASHIER",
        bufferTime: 0,
        specialtyItemNames: "",
        avatarUrl: "",
        isActive: true,
      },
      {
        tenantSlug: "serenity-spa",
        branchName: "Corniche Sanctuary",
        name: "Lina Al-Harbi",
        nameAr: "لينا الحربي",
        designationAr: "مديرة الفرع",
        email: "lina@serenityspa.demo",
        phone: "+966550002001",
        password: "StaffPassword123!",
        pinCode: "1234",
        role: "BRANCH_MANAGER",
        bufferTime: 10,
        specialtyItemNames: "HydraGlow Facial",
        avatarUrl: "",
        isActive: true,
      },
      {
        tenantSlug: "serenity-spa",
        branchName: "Corniche Sanctuary",
        name: "Sara Al-Qahtani",
        nameAr: "سارة القحطاني",
        designationAr: "أخصائية عناية",
        email: "sara@serenityspa.demo",
        phone: "+966550002002",
        password: "StaffPassword123!",
        pinCode: "4321",
        role: "WAITER",
        bufferTime: 15,
        specialtyItemNames: "Deep Tissue Massage (60m), HydraGlow Facial",
        avatarUrl: "",
        isActive: true,
      },
    ]
  );

  // 4b. StaffSchedules
  addSheet(
    "StaffSchedules",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "staffEmail", key: "staffEmail", width: 28 },
      { header: "dayOfWeek", key: "dayOfWeek", width: 18 },
      { header: "startTime", key: "startTime", width: 12 },
      { header: "endTime", key: "endTime", width: 12 },
      { header: "breakStartTime", key: "breakStartTime", width: 15 },
      { header: "breakEndTime", key: "breakEndTime", width: 15 },
      { header: "bufferTime", key: "bufferTime", width: 12 },
    ],
    [
      {
        tenantSlug: "al-nakheel-grill",
        staffEmail: "omar@alnakheel.demo",
        dayOfWeek: "0,1,2,3,4",
        startTime: "12:00",
        endTime: "20:00",
        breakStartTime: "16:00",
        breakEndTime: "16:30",
        bufferTime: 0,
      },
      {
        tenantSlug: "serenity-spa",
        staffEmail: "lina@serenityspa.demo",
        dayOfWeek: "0,1,2,3,4",
        startTime: "10:00",
        endTime: "18:00",
        breakStartTime: "13:30",
        breakEndTime: "14:30",
        bufferTime: 10,
      },
      {
        tenantSlug: "serenity-spa",
        staffEmail: "sara@serenityspa.demo",
        dayOfWeek: "0,1,2,3,4,6",
        startTime: "11:00",
        endTime: "21:00",
        breakStartTime: "15:00",
        breakEndTime: "16:00",
        bufferTime: 15,
      },
    ]
  );

  // 4c. OrderTypes
  addSheet(
    "OrderTypes",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "name", key: "name", width: 20 },
      { header: "nameAr", key: "nameAr", width: 20 },
      { header: "description", key: "description", width: 32 },
      { header: "descriptionAr", key: "descriptionAr", width: 32 },
      { header: "isActive", key: "isActive", width: 10 },
      { header: "branchNames", key: "branchNames", width: 26 },
    ],
    [
      { tenantSlug: "al-nakheel-grill", name: "Dine In", nameAr: "تناول في المطعم", description: "Order and dine at your table", descriptionAr: "اطلب وتناول الطعام في المطعم", isActive: true, branchNames: "ALL" },
      { tenantSlug: "al-nakheel-grill", name: "Takeaway", nameAr: "سفري", description: "Pick up from counter", descriptionAr: "استلام من الكاونتر", isActive: true, branchNames: "ALL" },
      { tenantSlug: "al-nakheel-grill", name: "Delivery", nameAr: "توصيل", description: "Delivered to your address", descriptionAr: "توصيل إلى عنوانك", isActive: true, branchNames: "ALL" },
      { tenantSlug: "al-nakheel-grill", name: "Deliver to Car", nameAr: "توصيل للسيارة", description: "Curbside delivery to your car", descriptionAr: "توصيل إلى سيارتك", isActive: true, branchNames: "Olaya Flagship" },
      { tenantSlug: "serenity-spa", name: "Scheduled", nameAr: "حجز موعد", description: "Book a scheduled spa session", descriptionAr: "حجز جلسة سبا بموعد مسبق", isActive: true, branchNames: "ALL" },
      { tenantSlug: "serenity-spa", name: "In-Spa", nameAr: "في السبا", description: "Walk-in spa service", descriptionAr: "خدمة مباشرة في السبا", isActive: true, branchNames: "ALL" },
    ]
  );

  // 5. MenuCategories
  addSheet(
    "MenuCategories",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "name", key: "name", width: 22 },
      { header: "nameAr", key: "nameAr", width: 22 },
      { header: "order", key: "order", width: 10 },
      { header: "imageUrl", key: "imageUrl", width: 42 },
    ],
    [
      {
        tenantSlug: "al-nakheel-grill",
        name: "Signature Grills",
        nameAr: "المشويات الخاصة",
        order: 1,
        imageUrl: "https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=600",
      },
      {
        tenantSlug: "al-nakheel-grill",
        name: "Cold Appetizers",
        nameAr: "المقبلات الباردة",
        order: 2,
        imageUrl: "https://images.unsplash.com/photo-1541518763669-27fef04b14ea?w=600",
      },
      {
        tenantSlug: "al-nakheel-grill",
        name: "Fresh Drinks",
        nameAr: "المشروبات الطازجة",
        order: 3,
        imageUrl: "https://images.unsplash.com/photo-1513558161293-cdaf765ed2fd?w=600",
      },
      {
        tenantSlug: "serenity-spa",
        name: "Massage Therapy",
        nameAr: "جلسات المساج",
        order: 1,
        imageUrl: "https://images.unsplash.com/photo-1544161515-4ab6ce6db874?w=600",
      },
      {
        tenantSlug: "serenity-spa",
        name: "Facial Treatments",
        nameAr: "العناية بالبشرة",
        order: 2,
        imageUrl: "https://images.unsplash.com/photo-1570172619644-dfd03ed5d881?w=600",
      },
    ]
  );

  // 6. MenuItems
  addSheet(
    "MenuItems",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "categoryName", key: "categoryName", width: 20 },
      { header: "branchNames", key: "branchNames", width: 26 },
      { header: "orderTypeNames", key: "orderTypeNames", width: 28 },
      { header: "name", key: "name", width: 24 },
      { header: "nameAr", key: "nameAr", width: 24 },
      { header: "description", key: "description", width: 38 },
      { header: "descriptionAr", key: "descriptionAr", width: 34 },
      { header: "price", key: "price", width: 10 },
      { header: "prepTime", key: "prepTime", width: 12 },
      { header: "isAvailable", key: "isAvailable", width: 12 },
      { header: "isChefPick", key: "isChefPick", width: 12 },
      { header: "imageUrl", key: "imageUrl", width: 42 },
      { header: "modifiersJson", key: "modifiersJson", width: 36 },
    ],
    [
      {
        tenantSlug: "al-nakheel-grill",
        categoryName: "Signature Grills",
        branchNames: "ALL",
        orderTypeNames: "Dine In, Takeaway, Delivery",
        name: "Mixed Grill Platter",
        nameAr: "طبق مشويات مشكل",
        description: "Lamb kebab, shish tawook, beef tikka with grilled veggies & garlic sauce.",
        descriptionAr: "كباب لحم، شيش طاووق، تكة لحم مع خضار مشوية.",
        price: 78,
        prepTime: 20,
        isAvailable: true,
        isChefPick: true,
        imageUrl: "https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=800",
        modifiersJson: '[{"name":"Portion","required":true,"options":[{"name":"Single","price":0},{"name":"Double","price":45}]}]',
      },
      {
        tenantSlug: "al-nakheel-grill",
        categoryName: "Cold Appetizers",
        branchNames: "ALL",
        orderTypeNames: "ALL",
        name: "Creamy Hummus",
        nameAr: "حمص بالطحينة",
        description: "Classic Levantine hummus topped with extra virgin olive oil.",
        descriptionAr: "حمص تقليدي مع زيت الزيتون البكر.",
        price: 22,
        prepTime: 5,
        isAvailable: true,
        isChefPick: false,
        imageUrl: "https://images.unsplash.com/photo-1541518763669-27fef04b14ea?w=800",
        modifiersJson: "[]",
      },
      {
        tenantSlug: "al-nakheel-grill",
        categoryName: "Fresh Drinks",
        branchNames: "Olaya Flagship",
        orderTypeNames: "Dine In, Takeaway",
        name: "Mint Lemonade",
        nameAr: "ليمون بالنعناع",
        description: "Freshly squeezed lemon blended with garden mint.",
        descriptionAr: "عصير ليمون طازج مع أوراق النعناع.",
        price: 18,
        prepTime: 5,
        isAvailable: true,
        isChefPick: false,
        imageUrl: "https://images.unsplash.com/photo-1513558161293-cdaf765ed2fd?w=800",
        modifiersJson: "[]",
      },
      {
        tenantSlug: "serenity-spa",
        categoryName: "Massage Therapy",
        branchNames: "ALL",
        orderTypeNames: "Scheduled, In-Spa",
        name: "Deep Tissue Massage (60m)",
        nameAr: "مساج الأنسجة العميقة (60 دقيقة)",
        description: "Targeted pressure massage to release chronic muscle tension.",
        descriptionAr: "جلسة مساج عميقة لتخفيف توتر العضلات.",
        price: 320,
        prepTime: 60,
        isAvailable: true,
        isChefPick: true,
        imageUrl: "https://images.unsplash.com/photo-1544161515-4ab6ce6db874?w=800",
        modifiersJson: '[{"name":"Aroma Oil","required":false,"options":[{"name":"Lavender","price":0},{"name":"Eucalyptus","price":25}]}]',
      },
      {
        tenantSlug: "serenity-spa",
        categoryName: "Facial Treatments",
        branchNames: "ALL",
        orderTypeNames: "Scheduled, In-Spa",
        name: "HydraGlow Facial",
        nameAr: "تنظيف البشرة هيدرا جلو",
        description: "Deep cleansing and hydrating facial for radiant skin.",
        descriptionAr: "تنظيف عميق وترطيب لنضارة البشرة.",
        price: 280,
        prepTime: 45,
        isAvailable: true,
        isChefPick: false,
        imageUrl: "https://images.unsplash.com/photo-1570172619644-dfd03ed5d881?w=800",
        modifiersJson: "[]",
      },
    ]
  );

  // 7. PosDevices
  addSheet(
    "PosDevices",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "branchName", key: "branchName", width: 22 },
      { header: "name", key: "name", width: 20 },
      { header: "nameAr", key: "nameAr", width: 20 },
      { header: "deviceKey", key: "deviceKey", width: 16 },
    ],
    [
      { tenantSlug: "al-nakheel-grill", branchName: "Olaya Flagship", name: "POS Counter 1", nameAr: "كاشير 1", deviceKey: "" },
      { tenantSlug: "al-nakheel-grill", branchName: "Tahlia Branch", name: "POS Counter 1", nameAr: "كاشير 1", deviceKey: "" },
      { tenantSlug: "serenity-spa", branchName: "Corniche Sanctuary", name: "Reception POS", nameAr: "نقطة بيع الاستقبال", deviceKey: "" },
    ]
  );

  // 8. PagerDevices
  addSheet(
    "PagerDevices",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "branchName", key: "branchName", width: 22 },
      { header: "name", key: "name", width: 22 },
      { header: "nameAr", key: "nameAr", width: 22 },
      { header: "deviceKey", key: "deviceKey", width: 16 },
    ],
    [
      { tenantSlug: "al-nakheel-grill", branchName: "Olaya Flagship", name: "Pickup Pager 1", nameAr: "نداء الطلبات 1", deviceKey: "" },
      { tenantSlug: "serenity-spa", branchName: "Corniche Sanctuary", name: "Lounge Pager 1", nameAr: "نداء الصالة 1", deviceKey: "" },
    ]
  );

  // 9. QrCashiers
  addSheet(
    "QrCashiers",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "branchName", key: "branchName", width: 22 },
      { header: "name", key: "name", width: 22 },
      { header: "qrCode", key: "qrCode", width: 26 },
    ],
    [
      { tenantSlug: "al-nakheel-grill", branchName: "Olaya Flagship", name: "Cashier Express 1", qrCode: "" },
      { tenantSlug: "al-nakheel-grill", branchName: "Tahlia Branch", name: "Cashier Express 1", qrCode: "" },
      { tenantSlug: "serenity-spa", branchName: "Corniche Sanctuary", name: "Reception QR", qrCode: "" },
    ]
  );

  // 10. QrTables
  addSheet(
    "QrTables",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "branchName", key: "branchName", width: 22 },
      { header: "label", key: "label", width: 18 },
      { header: "labelAr", key: "labelAr", width: 18 },
      { header: "seats", key: "seats", width: 10 },
      { header: "zone", key: "zone", width: 16 },
      { header: "zoneAr", key: "zoneAr", width: 16 },
      { header: "qrCode", key: "qrCode", width: 24 },
    ],
    [
      { tenantSlug: "al-nakheel-grill", branchName: "Olaya Flagship", label: "Table 1", labelAr: "طاولة 1", seats: 4, zone: "Main", zoneAr: "الصالة", qrCode: "" },
      { tenantSlug: "al-nakheel-grill", branchName: "Olaya Flagship", label: "Table 2", labelAr: "طاولة 2", seats: 6, zone: "Family", zoneAr: "العائلات", qrCode: "" },
      { tenantSlug: "al-nakheel-grill", branchName: "Tahlia Branch", label: "Table 1", labelAr: "طاولة 1", seats: 4, zone: "Terrace", zoneAr: "التراس", qrCode: "" },
      { tenantSlug: "serenity-spa", branchName: "Corniche Sanctuary", label: "Suite A", labelAr: "جناح أ", seats: 1, zone: "VIP Wing", zoneAr: "جناح كبار الشخصيات", qrCode: "" },
      { tenantSlug: "serenity-spa", branchName: "Corniche Sanctuary", label: "Suite B", labelAr: "جناح ب", seats: 2, zone: "Couples Wing", zoneAr: "جناح الأزواج", qrCode: "" },
    ]
  );

  // 11. LoyaltyConfig (Points & Associated Menu Items)
  addSheet(
    "LoyaltyConfig",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "subLoyalty", key: "subLoyalty", width: 12 },
      { header: "loyaltyEnabled", key: "loyaltyEnabled", width: 14 },
      { header: "loyaltyAddPoints", key: "loyaltyAddPoints", width: 16 },
      { header: "loyaltyRedeemPoints", key: "loyaltyRedeemPoints", width: 18 },
      { header: "loyaltyEarnMode", key: "loyaltyEarnMode", width: 16 },
      { header: "loyaltyEarnRate", key: "loyaltyEarnRate", width: 15 },
      { header: "loyaltyRedeemRate", key: "loyaltyRedeemRate", width: 17 },
      { header: "earnEligibleItemNames", key: "earnEligibleItemNames", width: 38 },
      { header: "redeemEligibleItemNames", key: "redeemEligibleItemNames", width: 38 },
      { header: "itemPointsRules", key: "itemPointsRules", width: 42 },
    ],
    [
      {
        tenantSlug: "al-nakheel-grill",
        subLoyalty: true,
        loyaltyEnabled: true,
        loyaltyAddPoints: true,
        loyaltyRedeemPoints: true,
        loyaltyEarnMode: "spend",
        loyaltyEarnRate: 2,
        loyaltyRedeemRate: 100,
        earnEligibleItemNames: "ALL",
        redeemEligibleItemNames: "Mixed Grill Platter, Creamy Hummus, Mint Lemonade",
        itemPointsRules: "Mixed Grill Platter:50, Creamy Hummus:15, Mint Lemonade:10",
      },
      {
        tenantSlug: "serenity-spa",
        subLoyalty: true,
        loyaltyEnabled: true,
        loyaltyAddPoints: true,
        loyaltyRedeemPoints: true,
        loyaltyEarnMode: "item",
        loyaltyEarnRate: 1,
        loyaltyRedeemRate: 50,
        earnEligibleItemNames: "Deep Tissue Massage (60m), HydraGlow Facial",
        redeemEligibleItemNames: "HydraGlow Facial",
        itemPointsRules: "Deep Tissue Massage (60m):120, HydraGlow Facial:100",
      },
    ]
  );

  // 12. LoyaltyTiers
  addSheet(
    "LoyaltyTiers",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "id", key: "id", width: 14 },
      { header: "name", key: "name", width: 14 },
      { header: "level", key: "level", width: 8 },
      { header: "icon", key: "icon", width: 8 },
      { header: "minOrders", key: "minOrders", width: 12 },
      { header: "minPurchaseValue", key: "minPurchaseValue", width: 16 },
      { header: "dailyCap", key: "dailyCap", width: 12 },
      { header: "dailyCapType", key: "dailyCapType", width: 14 },
      { header: "status", key: "status", width: 10 },
    ],
    [
      { tenantSlug: "al-nakheel-grill", id: "starter", name: "Starter", level: 1, icon: "⭐", minOrders: 0, minPurchaseValue: 0, dailyCap: 0, dailyCapType: "blocked", status: "active" },
      { tenantSlug: "al-nakheel-grill", id: "bronze", name: "Bronze", level: 2, icon: "🥉", minOrders: 5, minPurchaseValue: 100, dailyCap: 150, dailyCapType: "capped", status: "active" },
      { tenantSlug: "al-nakheel-grill", id: "silver", name: "Silver", level: 3, icon: "🥈", minOrders: 15, minPurchaseValue: 400, dailyCap: 350, dailyCapType: "capped", status: "active" },
      { tenantSlug: "al-nakheel-grill", id: "gold", name: "Gold", level: 4, icon: "🥇", minOrders: 30, minPurchaseValue: 800, dailyCap: 600, dailyCapType: "capped", status: "active" },
      { tenantSlug: "al-nakheel-grill", id: "platinum", name: "Platinum", level: 5, icon: "💎", minOrders: 50, minPurchaseValue: 1500, dailyCap: "", dailyCapType: "unlimited", status: "active" },
    ]
  );

  // 13. StampPrograms (Stamps, Messages & Associated Menu Items)
  addSheet(
    "StampPrograms",
    [
      { header: "tenantSlug", key: "tenantSlug", width: 20 },
      { header: "subStamps", key: "subStamps", width: 12 },
      { header: "enabled", key: "enabled", width: 10 },
      { header: "nameEn", key: "nameEn", width: 24 },
      { header: "nameAr", key: "nameAr", width: 24 },
      { header: "requiredStamps", key: "requiredStamps", width: 15 },
      { header: "rewardTextEn", key: "rewardTextEn", width: 34 },
      { header: "rewardTextAr", key: "rewardTextAr", width: 34 },
      { header: "cardBgColor", key: "cardBgColor", width: 14 },
      { header: "cardTextColor", key: "cardTextColor", width: 14 },
      { header: "eligibleItemNames", key: "eligibleItemNames", width: 36 },
      { header: "rewardItemName", key: "rewardItemName", width: 26 },
      { header: "expiryDays", key: "expiryDays", width: 12 },
    ],
    [
      {
        tenantSlug: "al-nakheel-grill",
        subStamps: true,
        enabled: true,
        nameEn: "Drink & Grill Stamp Card",
        nameAr: "بطاقة أختام المشروبات والمشويات",
        requiredStamps: 6,
        rewardTextEn: "Free Mint Lemonade on your 6th stamp!",
        rewardTextAr: "ليمون بالنعناع مجاني عند الختم السادس!",
        cardBgColor: "#7F1D1D",
        cardTextColor: "#FFFFFF",
        eligibleItemNames: "Mixed Grill Platter, Mint Lemonade",
        rewardItemName: "Mint Lemonade",
        expiryDays: 30,
      },
      {
        tenantSlug: "serenity-spa",
        subStamps: true,
        enabled: true,
        nameEn: "Spa Wellness Card",
        nameAr: "بطاقة أختام السبا",
        requiredStamps: 5,
        rewardTextEn: "Complimentary HydraGlow Facial on 5th visit!",
        rewardTextAr: "جلسة هيدرا جلو مجانية في الزيارة الخامسة!",
        cardBgColor: "#134E4A",
        cardTextColor: "#FFFFFF",
        eligibleItemNames: "Deep Tissue Massage (60m), HydraGlow Facial",
        rewardItemName: "HydraGlow Facial",
        expiryDays: 60,
      },
    ]
  );

  const outPath = path.join(__dirname, "demo-seed-template.xlsx");
  await wb.xlsx.writeFile(outPath);
  console.log(`Generated Excel template: ${outPath}`);
}

generateTemplate().catch((err) => {
  console.error("Failed to generate template:", err);
  process.exit(1);
});
