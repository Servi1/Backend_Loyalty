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
        sheet: "Staff",
        purpose: "Staff users & managers per branch",
        notes: "Valid roles: BRAND_MANAGER, BRANCH_MANAGER, CASHIER, WAITER, KITCHEN, WAREHOUSE_MANAGER, CUSTOM. Paste avatarUrl if desired.",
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
        avatarUrl: "",
        isActive: true,
      },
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

  const outPath = path.join(__dirname, "demo-seed-template.xlsx");
  await wb.xlsx.writeFile(outPath);
  console.log(`Generated Excel template: ${outPath}`);
}

generateTemplate().catch((err) => {
  console.error("Failed to generate template:", err);
  process.exit(1);
});
