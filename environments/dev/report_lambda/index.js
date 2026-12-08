import {
  GetSecretValueCommand,
  SecretsManagerClient
} from "@aws-sdk/client-secrets-manager";
import PDFDocument from "pdfkit";
import mysql from "mysql2/promise";

const requiredEnvironmentVariables = ["DB_SECRET_ARN", "REPORT_QUERY"];
const genderLabels = ["Unalabeled", "Boy", "Girl"];
const ageGroupLabels = ["2-4", "5-9", "10-14"];
const ageNotRecordedLabel = "Not recorded";
const secretsManager = new SecretsManagerClient({});
const colors = {
  ink: "#18352B",
  green: "#28765B",
  lightGreen: "#EAF3EE",
  orange: "#E79A42",
  muted: "#65736D",
  line: "#DCE4DF",
  white: "#FFFFFF"
};

const parseEvent = (event) => {
  if (event?.body === undefined) return event || {};
  if (typeof event.body !== "string") return event.body;

  try {
    return JSON.parse(event.body);
  } catch {
    throw new Error("Request body must be valid JSON");
  }
};

const parseDate = (value, name) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${name} must use the YYYY-MM-DD format`);
  }

  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${name} is not a valid calendar date`);
  }

  return parsed;
};

const getReportPeriod = ({ weekStart, weekEnd }) => {
  const start = parseDate(weekStart, "weekStart");
  const inclusiveEnd = parseDate(weekEnd, "weekEnd");
  if (inclusiveEnd < start) {
    throw new Error("weekEnd must be on or after weekStart");
  }

  const endExclusive = new Date(inclusiveEnd);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);

  return {
    start,
    endExclusive,
    label: `${weekStart} - ${weekEnd}`
  };
};

const getDatabaseCredentials = async () => {
  const response = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_ARN })
  );

  if (!response.SecretString) {
    throw new Error("The database secret does not contain SecretString");
  }

  const credentials = JSON.parse(response.SecretString);
  const requiredCredentials = [
    "host",
    "port",
    "database",
    "username",
    "password"
  ];
  const missingCredentials = requiredCredentials.filter(
    (name) => credentials[name] === undefined || credentials[name] === ""
  );

  if (missingCredentials.length > 0) {
    throw new Error(
      `Database secret is missing: ${missingCredentials.join(", ")}`
    );
  }

  return credentials;
};

const getConnection = (credentials) =>
  mysql.createConnection({
    host: credentials.host,
    port: Number(credentials.port),
    database: credentials.database,
    user: credentials.username,
    password: credentials.password,
    timezone: "Z"
  });

const getReportData = async (connection, centerId, period) => {
  const [rows] = await connection.execute(process.env.REPORT_QUERY, [
    centerId,
    period.start,
    period.endExclusive
  ]);

  if (rows.length === 0) {
    throw new Error(`No collection center found for id '${centerId}'`);
  }

  const centerName = rows[0].center_name;
  if (typeof centerName !== "string" || !centerName.trim()) {
    throw new Error("REPORT_QUERY must return a non-empty center_name alias");
  }

  const dropoffs = rows
    .filter(
      (row) => row.dropoff_number !== null && row.dropoff_number !== undefined
    )
    .map((row) => {
      const boxCount = Number(row.box_count);
      if (!Number.isSafeInteger(boxCount) || boxCount < 0) {
        throw new Error("REPORT_QUERY returned an invalid box_count");
      }

      const gender = String(row.gender_category || "Unalabeled").trim();
      const normalizedGender = genderLabels.find(
        (label) => label.toLowerCase() === gender.toLowerCase()
      );
      if (!normalizedGender) {
        throw new Error(
          `REPORT_QUERY returned an unsupported gender_category '${gender}'`
        );
      }

      const ageGroup =
        row.age_group === null || row.age_group === undefined
          ? null
          : String(row.age_group).trim();
      if (ageGroup !== null && !ageGroupLabels.includes(ageGroup)) {
        throw new Error(
          `REPORT_QUERY returned an unsupported age_group '${ageGroup}'`
        );
      }

      const date =
        row.dropoff_date instanceof Date
          ? row.dropoff_date
          : new Date(row.dropoff_date);
      if (!row.dropoff_date || Number.isNaN(date.getTime())) {
        throw new Error("REPORT_QUERY returned an invalid dropoff_date");
      }

      return {
        id: String(row.dropoff_number),
        date,
        gender: normalizedGender,
        ageGroup,
        boxes: boxCount
      };
    });

  return { centerName: centerName.trim(), dropoffs };
};

const summarizeDropoffs = (
  dropoffs,
  periodStart,
  daysInPeriod,
  utcOffsetMinutes
) => {
  const genders = new Map(
    genderLabels.map((label) => [
      label,
      {
        name: label,
        dropoffIds: new Set(),
        boxes: 0
      }
    ])
  );
  const ageGroups = new Map(
    [...ageGroupLabels, ageNotRecordedLabel].map((label) => [
      label,
      {
        name: label,
        dropoffIds: new Set(),
        boxes: 0
      }
    ])
  );
  const dailyRows = Array.from({ length: daysInPeriod }, (_, index) => {
    const date = new Date(periodStart.getTime() + index * 86_400_000);
    const dateKey = date.toISOString().slice(0, 10);
    const label = new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      month: "short",
      day: "numeric",
      timeZone: "UTC"
    }).format(date);
    return {
      dateKey,
      name: label,
      dropoffIds: new Set(),
      boxes: 0
    };
  });
  const dailyRowsByDate = new Map(
    dailyRows.map((row) => [row.dateKey, row])
  );
  const dropoffIds = new Set();
  let totalBoxes = 0;
  const genderAgeGroups = new Map();

  for (const dropoff of dropoffs) {
    dropoffIds.add(dropoff.id);
    totalBoxes += dropoff.boxes;

    const gender = genders.get(dropoff.gender);
    gender.dropoffIds.add(dropoff.id);
    gender.boxes += dropoff.boxes;

    const ageGroup = ageGroups.get(
      dropoff.ageGroup ?? ageNotRecordedLabel
    );
    if (!ageGroup) {
      throw new Error(`Unsupported age group '${dropoff.ageGroup}'`);
    }
    ageGroup.dropoffIds.add(dropoff.id);
    ageGroup.boxes += dropoff.boxes;

    const ageGroupName = dropoff.ageGroup ?? ageNotRecordedLabel;
    const classificationKey = `${dropoff.gender}\u0000${ageGroupName}`;
    const classification = genderAgeGroups.get(classificationKey) || {
      gender: dropoff.gender,
      ageGroup: ageGroupName,
      boxes: 0
    };
    classification.boxes += dropoff.boxes;
    genderAgeGroups.set(classificationKey, classification);

    const localDate = new Date(
      dropoff.date.getTime() + utcOffsetMinutes * 60_000
    );
    const dateKey = localDate.toISOString().slice(0, 10);
    const weekday = dailyRowsByDate.get(dateKey);
    if (!weekday) {
      throw new Error(
        `Drop-off '${dropoff.id}' falls outside the report period`
      );
    }
    weekday.dropoffIds.add(dropoff.id);
    weekday.boxes += dropoff.boxes;
  }

  const toRows = (groups) =>
    [...groups.values()].map((group) => ({
      name: group.name,
      dropoffs: group.dropoffIds.size,
      boxes: group.boxes
    }));
  const highestImpactGroup = (groups) => {
    const leader = groups.reduce((highest, group) =>
      group.boxes > highest.boxes ? group : highest
    );
    return leader.boxes > 0 ? leader : null;
  };

  return {
    totalBoxes,
    totalDropoffs: dropoffIds.size,
    averageDropoffsPerDay: dropoffIds.size / daysInPeriod,
    genders: toRows(genders),
    ageGroups: toRows(ageGroups),
    weekdays: dailyRows.map((row) => ({
      name: row.name,
      dropoffs: row.dropoffIds.size,
      boxes: row.boxes
    })),
    genderAgeGroups: [...genderAgeGroups.values()].sort((left, right) => {
      const genderOrder = genderLabels.indexOf(left.gender) -
        genderLabels.indexOf(right.gender);
      if (genderOrder !== 0) return genderOrder;
      const ageLabels = [...ageGroupLabels, ageNotRecordedLabel];
      return ageLabels.indexOf(left.ageGroup) - ageLabels.indexOf(right.ageGroup);
    }),
    topGender: highestImpactGroup(toRows(genders)),
    topAgeGroup: highestImpactGroup(
      ageGroupLabels.map((label) => ageGroups.get(label))
    )
  };
};

const getDropoffDetails = (dropoffs) => {
  const detailsById = new Map();
  for (const dropoff of dropoffs) {
    const detail = detailsById.get(dropoff.id) || {
      id: dropoff.id,
      date: dropoff.date,
      genders: new Set(),
      ageGroups: new Set(),
      boxes: 0
    };
    detail.genders.add(dropoff.gender);
    detail.ageGroups.add(dropoff.ageGroup ?? ageNotRecordedLabel);
    detail.boxes += dropoff.boxes;
    detailsById.set(dropoff.id, detail);
  }

  return [...detailsById.values()].map((detail) => ({
    ...detail,
    gender: [...detail.genders].join(", "),
    ageGroup: [...detail.ageGroups].join(", ")
  }));
};

const formatDropoffDate = (value, utcOffsetMinutes) => {
  if (!value) return "-";
  const date = new Date(
    (value instanceof Date ? value : new Date(value)).getTime() +
      utcOffsetMinutes * 60_000
  );
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
    timeZone: "UTC"
  }).format(date);
};

const formatGeneratedAt = (value, utcOffsetMinutes) => {
  const date = new Date(
    value.getTime() + utcOffsetMinutes * 60_000
  );
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC"
  }).format(date);
};

const truncate = (document, value, width) => {
  let text = String(value);
  while (text.length > 1 && document.widthOfString(`${text}...`) > width) {
    text = text.slice(0, -1);
  }
  return text === String(value) ? text : `${text}...`;
};

const drawTableHeading = (document, title, columns, y) => {
  const left = document.page.margins.left;
  document
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor(colors.ink)
    .text(title, left, y);
  const headerY = y + 22;
  document
    .rect(
      left,
      headerY,
      document.page.width - left - document.page.margins.right,
      22
    )
    .fill(colors.lightGreen);
  document.font("Helvetica-Bold").fontSize(8).fillColor(colors.green);
  for (const column of columns) {
    document.text(column.label, column.x, headerY + 7, {
      width: column.width,
      align: column.align || "left",
      lineBreak: false
    });
  }
  return headerY + 30;
};

const addPageIfNeeded = (document, y, requiredHeight) => {
  if (
    y + requiredHeight <=
    document.page.height - document.page.margins.bottom - 24
  ) {
    return y;
  }

  document.addPage();
  return document.page.margins.top;
};

const drawReportTable = (
  document,
  title,
  columns,
  rows,
  y,
  totalRow = null
) => {
  y = addPageIfNeeded(document, y, rows.length > 0 || totalRow ? 78 : 54);
  y = drawTableHeading(document, title, columns, y);

  if (rows.length === 0) {
    document
      .font("Helvetica")
      .fontSize(9)
      .fillColor(colors.muted)
      .text("No drop-offs recorded for this period.", columns[0].x, y + 4);
    y += 27;
  }

  for (const row of rows) {
    if (y + 23 > document.page.height - document.page.margins.bottom - 24) {
      document.addPage();
      y = drawTableHeading(
        document,
        `${title} (continued)`,
        columns,
        document.page.margins.top
      );
    }

    document.font("Helvetica").fontSize(9).fillColor(colors.ink);
    row.forEach((value, index) => {
      const column = columns[index];
      document.text(truncate(document, value, column.width), column.x, y, {
        width: column.width,
        align: column.align || "left",
        lineBreak: false
      });
    });
    y += 22;
    document
      .moveTo(document.page.margins.left, y - 8)
      .lineTo(document.page.width - document.page.margins.right, y - 8)
      .strokeColor(colors.line)
      .lineWidth(0.5)
      .stroke();
  }

  if (totalRow) {
    if (y + 27 > document.page.height - document.page.margins.bottom - 24) {
      document.addPage();
      y = drawTableHeading(
        document,
        `${title} (continued)`,
        columns,
        document.page.margins.top
      );
    }

    document
      .roundedRect(
        document.page.margins.left,
        y - 4,
        document.page.width -
          document.page.margins.left -
          document.page.margins.right,
        23,
        2
      )
      .fill(colors.lightGreen);
    document.font("Helvetica-Bold").fontSize(8.5).fillColor(colors.ink);
    totalRow.forEach((value, index) => {
      if (!value) return;
      const column = columns[index];
      document.text(truncate(document, value, column.width), column.x, y + 2, {
        width: column.width,
        align: column.align || "left",
        lineBreak: false
      });
    });
    y += 27;
  }

  return y + 15;
};

const drawComparisonChart = (document, title, subtitle, rows, x, y, width) => {
  const panelHeight = 184;
  const plotX = x + 34;
  const plotY = y + 48;
  const plotWidth = width - 46;
  const plotHeight = 78;
  const totalBoxes = rows.reduce((total, row) => total + row.boxes, 0);
  const slotWidth = plotWidth / rows.length;
  const barWidth = Math.min(30, slotWidth * 0.48);

  document.roundedRect(x, y, width, panelHeight, 4).fill("#F7F9F7");
  document
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor(colors.ink)
    .text(title, x + 12, y + 11, { width: width - 24 });
  document
    .font("Helvetica")
    .fontSize(7)
    .fillColor(colors.muted)
    .text(subtitle, x + 12, y + 27);

  for (const percentage of [100, 50, 0]) {
    const gridY = plotY + plotHeight * (1 - percentage / 100);
    document
      .font("Helvetica")
      .fontSize(6.5)
      .fillColor(colors.muted)
      .text(`${percentage}%`, x + 3, gridY - 3, { width: 26, align: "right" });
    document
      .moveTo(plotX, gridY)
      .lineTo(plotX + plotWidth, gridY)
      .strokeColor(percentage === 0 ? colors.green : colors.line)
      .lineWidth(percentage === 0 ? 0.9 : 0.5)
      .stroke();
  }

  rows.forEach((row, index) => {
    const percentage = totalBoxes > 0 ? (row.boxes / totalBoxes) * 100 : 0;
    const barHeight = (plotHeight * percentage) / 100;
    const barX = plotX + index * slotWidth + (slotWidth - barWidth) / 2;
    const barY = plotY + plotHeight - barHeight;
    const labelCenter = plotX + index * slotWidth + slotWidth / 2;

    if (barHeight > 0) {
      document
        .rect(barX, barY, barWidth, barHeight)
        .fill(index === 0 ? colors.orange : colors.green);
    }
    document
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(colors.ink)
      .text(
        `${percentage.toFixed(1)}%`,
        labelCenter - slotWidth / 2,
        Math.max(plotY - 1, barY - 12),
        {
          width: slotWidth,
          align: "center",
          lineBreak: false
        }
      );
    document
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(colors.ink)
      .text(row.name, labelCenter - slotWidth / 2, plotY + plotHeight + 7, {
        width: slotWidth,
        align: "center",
        lineBreak: false
      });
    document
      .font("Helvetica")
      .fontSize(6.5)
      .fillColor(colors.muted)
      .text(
        `${row.boxes} boxes`,
        labelCenter - slotWidth / 2,
        plotY + plotHeight + 19,
        {
          width: slotWidth,
          align: "center",
          lineBreak: false
        }
      );
    document
      .font("Helvetica")
      .fontSize(6.5)
      .fillColor(colors.muted)
      .text(
        `${row.dropoffs} drop-offs`,
        labelCenter - slotWidth / 2,
        plotY + plotHeight + 30,
        {
          width: slotWidth,
          align: "center",
          lineBreak: false
        }
      );
  });

  return y + panelHeight;
};

export const generateReportPdf = async ({
  centerName,
  periodLabel,
  dropoffs,
  periodStart,
  daysInPeriod = 7,
  utcOffsetMinutes = 0,
  generatedAt = new Date(),
  sourceNote =
    "Source: BlessedBox data returned by the configured report query. Ages are shown as recorded."
}) => {
  if (!Array.isArray(dropoffs)) {
    throw new Error("dropoffs must be an array");
  }
  if (!Number.isSafeInteger(daysInPeriod) || daysInPeriod < 1) {
    throw new Error("daysInPeriod must be a positive integer");
  }
  if (
    !Number.isSafeInteger(utcOffsetMinutes) ||
    utcOffsetMinutes < -720 ||
    utcOffsetMinutes > 840
  ) {
    throw new Error("utcOffsetMinutes must be between -720 and 840");
  }
  if (!(periodStart instanceof Date) || Number.isNaN(periodStart.getTime())) {
    throw new Error("periodStart must be a valid Date");
  }
  if (!(generatedAt instanceof Date) || Number.isNaN(generatedAt.getTime())) {
    throw new Error("generatedAt must be a valid Date");
  }

  const summary = summarizeDropoffs(
    dropoffs,
    periodStart,
    daysInPeriod,
    utcOffsetMinutes
  );
  const document = new PDFDocument({
    size: "A4",
    margins: { top: 48, bottom: 54, left: 48, right: 48 },
    bufferPages: true,
    info: {
      Title: `BlessedBox Weekly Collection Report - ${centerName}`,
      Author: "BlessedBox"
    }
  });
  const chunks = [];
  const pdfBuffer = new Promise((resolve, reject) => {
    document.on("data", (chunk) => chunks.push(chunk));
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });

  const pageWidth = document.page.width;
  const left = document.page.margins.left;
  const contentWidth = pageWidth - left - document.page.margins.right;

  document.rect(0, 0, pageWidth, 178).fill(colors.ink);
  document.rect(left, 42, 5, 48).fill(colors.orange);
  document
    .font("Helvetica-Bold")
    .fontSize(11)
    .fillColor(colors.orange)
    .text("BLESSEDBOX", left + 18, 43, { characterSpacing: 1.1 });
  document
    .font("Helvetica-Bold")
    .fontSize(25)
    .fillColor(colors.white)
    .text("Weekly collection report", left + 18, 65);
  document
    .font("Helvetica")
    .fontSize(12)
    .fillColor("#D8E6DF")
    .text(centerName, left + 18, 111, { width: contentWidth - 20 });
  document
    .font("Helvetica")
    .fontSize(9)
    .fillColor("#D8E6DF")
    .text(`Collection week  |  ${periodLabel}`, left + 18, 141);
  document
    .font("Helvetica")
    .fontSize(7.5)
    .fillColor("#D8E6DF")
    .text(
      `Generated  |  ${formatGeneratedAt(generatedAt, utcOffsetMinutes)}`,
      left + 18,
      158
    );

  document.roundedRect(left, 187, contentWidth, 65, 3).fill("#FFF2E1");
  document.rect(left, 187, 4, 65).fill(colors.orange);
  document
    .font("Helvetica-Bold")
    .fontSize(8)
    .fillColor(colors.ink)
    .text("UNOFFICIAL - FOR STUDY PURPOSES ONLY", left + 13, 194);
  document
    .font("Helvetica")
    .fontSize(7.5)
    .fillColor(colors.ink)
    .text(
      "Based only on BlessedBox data. This is not an official OCC report and does not represent OCC's official records or position. Box contents are not recorded or inferred.",
      left + 13,
      207,
      {
        width: contentWidth - 25
      }
    );
  document
    .font("Helvetica")
    .fontSize(6.5)
    .fillColor(colors.muted)
    .text(sourceNote, left + 13, 231, { width: contentWidth - 25 });

  let y = 267;
  const gap = 8;
  const cardWidth = (contentWidth - gap * 4) / 5;
  const metrics = [
    ["BOXES COLLECTED", summary.totalBoxes.toLocaleString("en-US")],
    ["DROP-OFFS", summary.totalDropoffs.toLocaleString("en-US")],
    ["AVG. DROP-OFFS / DAY", summary.averageDropoffsPerDay.toFixed(1)],
    ["TOP GENDER BY BOXES", summary.topGender?.name || "-"],
    ["TOP AGE BY BOXES", summary.topAgeGroup?.name || "-"]
  ];

  metrics.forEach(([label, value], index) => {
    const x = left + index * (cardWidth + gap);
    document.roundedRect(x, y, cardWidth, 66, 4).fill(colors.lightGreen);
    document
      .font("Helvetica-Bold")
      .fontSize(index > 2 ? 7 : 7.5)
      .fillColor(colors.muted)
      .text(label, x + 10, y + 11, { width: cardWidth - 20 });
    document
      .font("Helvetica-Bold")
      .fontSize(index > 2 ? 13 : 17)
      .fillColor(colors.ink)
      .text(value, x + 10, y + 31, {
        width: cardWidth - 20,
        lineBreak: false
      });
  });

  y += 91;
  const breakdownColumns = [
    { label: "DAY", x: left + 10, width: contentWidth - 210 },
    {
      label: "DROP-OFFS",
      x: left + contentWidth - 190,
      width: 90,
      align: "right"
    },
    { label: "BOXES", x: left + contentWidth - 85, width: 75, align: "right" }
  ];
  y = drawReportTable(
    document,
    "Drop-offs by day of week",
    breakdownColumns,
    summary.weekdays.map((row) => [
      row.name,
      row.dropoffs.toLocaleString("en-US"),
      row.boxes.toLocaleString("en-US")
    ]),
    y
  );

  const chartWidth = (contentWidth - 18) / 2;
  y = addPageIfNeeded(document, y, 200);
  drawComparisonChart(
    document,
    "Boxes by gender",
    "Percent of all gender-classified boxes",
    summary.genders,
    left,
    y,
    chartWidth
  );
  drawComparisonChart(
    document,
    "Boxes by age group",
    "Percent of all boxes; age not recorded shown separately",
    summary.ageGroups,
    left + chartWidth + 18,
    y,
    chartWidth
  );
  y += 200;

  const distributionColumns = [
    { label: "GENDER", x: left + 10, width: 110 },
    { label: "AGE GROUP", x: left + 135, width: 150 },
    {
      label: "BOXES",
      x: left + contentWidth - 125,
      width: 65,
      align: "right"
    },
    {
      label: "SHARE",
      x: left + contentWidth - 55,
      width: 45,
      align: "right"
    }
  ];
  const boxDistributionRows = summary.genderAgeGroups.map((row) => [
    row.gender,
    row.ageGroup,
    row.boxes.toLocaleString("en-US"),
    summary.totalBoxes > 0
      ? `${((row.boxes / summary.totalBoxes) * 100).toFixed(1)}%`
      : "0.0%"
  ]);
  y = drawReportTable(
    document,
    "Box counts by gender and age group",
    distributionColumns,
    boxDistributionRows,
    y,
    [
      "TOTAL",
      "",
      summary.totalBoxes.toLocaleString("en-US"),
      summary.totalBoxes > 0 ? "100.0%" : "0.0%"
    ]
  );
  y = addPageIfNeeded(document, y, 20);
  document
    .font("Helvetica")
    .fontSize(7)
    .fillColor(colors.muted)
    .text("Share is each row's boxes as a percentage of all boxes in this report.", left, y);
  y += 18;

  const detailColumns = [
    { label: "DROP-OFF #", x: left + 10, width: 116 },
    { label: "DATE", x: left + 140, width: 88 },
    { label: "GENDER", x: left + 238, width: 80 },
    { label: "AGE", x: left + 326, width: 68 },
    { label: "BOXES", x: left + contentWidth - 65, width: 55, align: "right" }
  ];
  const orderedDropoffs = getDropoffDetails(dropoffs).sort(
    (leftDropoff, rightDropoff) => leftDropoff.date - rightDropoff.date
  );
  y = drawReportTable(
    document,
    "Drop-off detail",
    detailColumns,
    orderedDropoffs.map((dropoff) => [
      dropoff.id,
      formatDropoffDate(dropoff.date, utcOffsetMinutes),
      dropoff.gender,
      dropoff.ageGroup,
      dropoff.boxes.toLocaleString("en-US")
    ]),
    y,
    [
      `TOTAL (${summary.totalDropoffs} DROP-OFFS)`,
      "",
      "",
      "",
      summary.totalBoxes.toLocaleString("en-US")
    ]
  );

  const pageRange = document.bufferedPageRange();
  const footerY =
    document.page.height - document.page.margins.bottom - 10;
  for (
    let page = pageRange.start;
    page < pageRange.start + pageRange.count;
    page += 1
  ) {
    document.switchToPage(page);
    document
      .font("Helvetica")
      .fontSize(8)
      .fillColor(colors.muted)
      .text(
        "BlessedBox  |  Collection impact report",
        left,
        footerY,
        {
          lineBreak: false
        }
      );
    document.text(
      `${page + 1} / ${pageRange.count}`,
      left,
      footerY,
      {
        width: contentWidth,
        align: "right",
        lineBreak: false
      }
    );
  }

  document.end();
  return pdfBuffer;
};

export const handler = async (event) => {
  const missingVariables = requiredEnvironmentVariables.filter(
    (name) => !process.env[name]
  );
  if (missingVariables.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missingVariables.join(", ")}`
    );
  }

  const input = parseEvent(event);
  if (!input?.centerId) throw new Error("centerId is required");
  const period = getReportPeriod(input);
  const credentials = await getDatabaseCredentials();
  const connection = await getConnection(credentials);

  try {
    const reportData = await getReportData(connection, input.centerId, period);
    const pdf = await generateReportPdf({
      ...reportData,
      periodLabel: period.label,
      periodStart: period.start,
      daysInPeriod: Math.ceil((period.endExclusive - period.start) / 86400000)
    });

    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="blessedbox-weekly-${input.centerId}-${input.weekStart}.pdf"`
      },
      body: pdf.toString("base64")
    };
  } finally {
    await connection.end();
  }
};
