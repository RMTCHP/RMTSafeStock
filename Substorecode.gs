/**
 * Sub-Store Inventory Data Check API
 *
 * Deploy this script as a standalone Apps Script Web App attached to the
 * dedicated Sub-Store spreadsheet. It intentionally uses separate sheets
 * from FG so Sub-Store imports cannot alter FG data.
 *
 * Sheets created automatically:
 * - SubStoreData: the latest normalized WMS snapshot
 * - SubStoreImportLog: audit log for each completed import
 * - SubStoreD365CompareCHP / SubStoreD365CompareG1P: latest D365 compare files
 */

var SUBSTORE_TIME_ZONE_ = 'Asia/Bangkok';
var SUBSTORE_DATA_SHEET_ = 'SubStoreData';
var SUBSTORE_IMPORT_LOG_SHEET_ = 'SubStoreImportLog';
var SUBSTORE_USERS_SHEET_ = 'SubStoreUsers';
var SUBSTORE_FILE_SUB_MAP_SHEET_ = 'SubStoreFileSubMap';
var SUBSTORE_D365_COMPARE_SHEETS_ = {
  CHP: 'SubStoreD365CompareCHP',
  G1P: 'SubStoreD365CompareG1P'
};
var SUBSTORE_D365_COMPARE_LOG_SHEET_ = 'SubStoreD365CompareLog';
var SUBSTORE_VERSION_PROPERTY_ = 'substore_data_version';
var SUBSTORE_NORMALIZED_SHEET_PROPERTY_ = 'substore_normalized_sheet_v1';
var substoreRequestDataSheet_ = null;

var SUBSTORE_DATA_HEADERS_ = [
  'fileNo', 'itemGroup', 'storageArea', 'lotNumber', 'quantity',
  'd365Code', 'subcon', 'recordedBy', 'recordedAt', 'recordKey',
  'actFileNo', 'actSubcon', 'actRack', 'actLot', 'actQty', 'actPackage', 'delta',
  'importBatchId', 'importedAt', 'sourceFileName', 'verificationAnswer', 'actPrd'
];

var SUBSTORE_IMPORT_LOG_HEADERS_ = [
  'importBatchId', 'importedAt', 'importedBy', 'sourceFileName',
  'sourceRowCount', 'savedRowCount', 'totalQuantity', 'warehouseCount',
  'status'
];

var SUBSTORE_USER_HEADERS_ = [
  'username', 'passwordHash', 'subcon', 'isActive', 'createdAt', 'updatedAt'
];

var SUBSTORE_FILE_SUB_MAP_HEADERS_ = [
  'fileNo', 'subcon', 'updatedAt'
];

var SUBSTORE_D365_COMPARE_LOG_HEADERS_ = [
  'batchId', 'source', 'sourceFileName', 'rowCount', 'importedBy', 'importedAt'
];

function doGet(e) {
  return substoreRoute_(e);
}

function doPost(e) {
  return substoreRoute_(e);
}

function substoreRoute_(e) {
  try {
    substoreRequestDataSheet_ = null;
    var request = substoreParseRequest_(e);
    var action = String(request.action || request.page || 'health').trim();
    if (action === 'getDatasetPresence') return substoreJson_(substoreGetDatasetPresence_());
    if (action === 'getDataVersion') return substoreJson_({ ok: true, version: substoreGetVersion_() });
    // Schema migration and the one-time normalization must not race writes.
    var schemaLock = LockService.getScriptLock();
    try {
      schemaLock.waitLock(30000);
      substoreEnsureSchema_();
    } finally {
      try { schemaLock.releaseLock(); } catch (_) {}
    }

    if (action === 'health') return substoreJson_({ ok: true, message: 'Sub-Store API is ready' });
    if (action === 'getSnapshot') return substoreJson_(substoreGetSnapshot_());
    if (action === 'listMonthlySnapshots') return substoreJson_(substoreListMonthlySnapshots_());
    if (action === 'getMonthlySnapshot') return substoreJson_(substoreGetMonthlySnapshot_(request));
    if (action === 'getMonthlySnapshotReadiness') return substoreJson_(substoreMonthlySnapshotReadiness_());
    if (action === 'saveMonthlySnapshot') return substoreJson_(substoreSaveMonthlySnapshot_(request));
    if (action === 'importSnapshot' || action === 'uploadData') return substoreJson_(substoreImportSnapshot_(request));
    if (action === 'clearSnapshot' || action === 'deleteAll') return substoreJson_(substoreClearSnapshot_(request));
    if (action === 'listUsers') return substoreJson_(substoreListUsers_());
    if (action === 'upsertUser') return substoreJson_(substoreUpsertUser_(request));
    if (action === 'deleteUser') return substoreJson_(substoreDeleteUser_(request));
    if (action === 'authenticateUser') return substoreJson_(substoreAuthenticateUser_(request));
    if (action === 'getMobileSnapshot') return substoreJson_(substoreGetMobileSnapshot_(request));
    if (action === 'getPrdOptions') return substoreJson_(substoreGetPrdOptions_(request));
    if (action === 'getPrdComparisonSources') return substoreJson_(substoreGetPrdComparisonSources_(request));
    if (action === 'saveActual') return substoreJson_(substoreSaveActual_(request));
    if (action === 'createFoundActual') return substoreJson_(substoreCreateFoundActual_(request));
    if (action === 'listFileSubMap') return substoreJson_(substoreListFileSubMap_());
    if (action === 'upsertFileSubMap') return substoreJson_(substoreUpsertFileSubMap_(request));
    if (action === 'deleteFileSubMap') return substoreJson_(substoreDeleteFileSubMap_(request));
    if (action === 'getD365CompareStatus') return substoreJson_(substoreGetD365CompareStatus_());
    if (action === 'importD365Compare') return substoreJson_(substoreImportD365Compare_(request));
    if (action === 'clearD365Compare') return substoreJson_(substoreClearD365Compare_(request));
    if (action === 'clearAllSubstoreDatasets') return substoreJson_(substoreClearAllDatasets_());

    // Compatibility response for the FG-shaped UI while Sub-Store.html is
    // being converted to the dedicated import format.
    if (action === 'getDataByName') return substoreJson_(substoreListRows_());

    return substoreJson_({ ok: false, message: 'Unknown action: ' + action });
  } catch (err) {
    return substoreJson_({ ok: false, message: String(err && err.message ? err.message : err) });
  }
}

function substoreParseRequest_(e) {
  var request = {};
  var params = (e && e.parameter) || {};
  Object.keys(params).forEach(function (key) { request[key] = params[key]; });

  var rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '';
  if (rawBody) {
    try {
      var jsonBody = JSON.parse(rawBody);
      if (jsonBody && typeof jsonBody === 'object') {
        Object.keys(jsonBody).forEach(function (key) { request[key] = jsonBody[key]; });
      }
    } catch (_) {
      // Form-urlencoded requests are already available in e.parameter.
    }
  }

  if (typeof request.data === 'string') {
    try { request.rows = JSON.parse(request.data); } catch (_) {}
  }
  if (typeof request.rows === 'string') {
    try { request.rows = JSON.parse(request.rows); } catch (_) {}
  }
  return request;
}

function substoreEnsureSchema_() {
  substoreEnsureDataSheet_();
  substoreEnsureSheet_(SUBSTORE_IMPORT_LOG_SHEET_, SUBSTORE_IMPORT_LOG_HEADERS_);
  substoreEnsureSheet_(SUBSTORE_USERS_SHEET_, SUBSTORE_USER_HEADERS_);
  substoreEnsureSheet_(SUBSTORE_FILE_SUB_MAP_SHEET_, SUBSTORE_FILE_SUB_MAP_HEADERS_);
}

function substoreGetDatasetPresence_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sources = {};
  var names = { WMS: SUBSTORE_DATA_SHEET_, CHP: SUBSTORE_D365_COMPARE_SHEETS_.CHP, G1P: SUBSTORE_D365_COMPARE_SHEETS_.G1P };
  Object.keys(names).forEach(function (name) {
    try {
      var sheet = ss.getSheetByName(names[name]);
      var hasData = !!sheet && sheet.getLastRow() >= 2 && sheet.getRange(2, 1, 1, Math.min(sheet.getLastColumn(), 6)).getValues()[0].some(function (value) {
        return value !== '' && value !== null;
      });
      sources[name] = { hasData: hasData };
    } catch (_) {
      sources[name] = { hasData: null };
    }
  });
  return { ok: true, sources: sources };
}

// SubStoreData has a deliberate, compact schema. Migrate earlier versions
// instead of appending columns, so raw WMS fields are not retained.
function substoreEnsureDataSheet_() {
  if (substoreRequestDataSheet_) return substoreRequestDataSheet_;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SUBSTORE_DATA_SHEET_);
  if (!sheet) sheet = ss.insertSheet(SUBSTORE_DATA_SHEET_);
  var normalizationKey = String(sheet.getSheetId());
  var properties = PropertiesService.getScriptProperties();

  if (sheet.getLastRow() === 0) {
    substoreWriteDataHeaders_(sheet);
    SpreadsheetApp.flush();
    properties.setProperty(SUBSTORE_NORMALIZED_SHEET_PROPERTY_, normalizationKey);
    substoreRequestDataSheet_ = sheet;
    return sheet;
  }

  var lastColumn = Math.max(sheet.getLastColumn(), 1);
  var existingHeaders = sheet.getRange(1, 1, 1, lastColumn).getValues()[0]
    .map(function (value) { return substoreText_(value); });
  if (existingHeaders.length < SUBSTORE_DATA_HEADERS_.length &&
      existingHeaders.every(function (header, index) { return header === SUBSTORE_DATA_HEADERS_[index]; })) {
    if (sheet.getMaxColumns() < SUBSTORE_DATA_HEADERS_.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), SUBSTORE_DATA_HEADERS_.length - sheet.getMaxColumns());
    var missingHeaders = SUBSTORE_DATA_HEADERS_.slice(existingHeaders.length);
    sheet.getRange(1, existingHeaders.length + 1, 1, missingHeaders.length).setValues([missingHeaders]);
    existingHeaders = existingHeaders.concat(missingHeaders);
  }
  var isCurrentSchema = existingHeaders.length === SUBSTORE_DATA_HEADERS_.length &&
    existingHeaders.every(function (header, index) { return header === SUBSTORE_DATA_HEADERS_[index]; });
  if (isCurrentSchema) {
    var storageAreaIndex = existingHeaders.indexOf('storageArea');
    var d365CodeIndex = existingHeaders.indexOf('d365Code');
    var lotNumberIndex = existingHeaders.indexOf('lotNumber');
    var recordKeyIndex = existingHeaders.indexOf('recordKey');
    if (properties.getProperty(SUBSTORE_NORMALIZED_SHEET_PROPERTY_) !== normalizationKey && storageAreaIndex !== -1 && d365CodeIndex !== -1 && lotNumberIndex !== -1 && recordKeyIndex !== -1 && sheet.getLastRow() > 1) {
      var currentRows = sheet.getRange(2, 1, sheet.getLastRow() - 1, SUBSTORE_DATA_HEADERS_.length).getValues();
      var changed = false;
      currentRows.forEach(function (row) {
        var normalizedStorageArea = substoreNormalizeStorageArea_(row[storageAreaIndex]);
        var normalizedRecordKey = substoreKey_([
          row[d365CodeIndex], normalizedStorageArea, row[lotNumberIndex]
        ]);
        if (row[storageAreaIndex] !== normalizedStorageArea || row[recordKeyIndex] !== normalizedRecordKey) {
          row[storageAreaIndex] = normalizedStorageArea;
          row[recordKeyIndex] = normalizedRecordKey;
          changed = true;
        }
      });
      if (changed) {
        sheet.getRange(2, 1, currentRows.length, SUBSTORE_DATA_HEADERS_.length).setValues(currentRows);
        substoreBumpVersion_();
      }
    }
    if (properties.getProperty(SUBSTORE_NORMALIZED_SHEET_PROPERTY_) !== normalizationKey) {
      SpreadsheetApp.flush();
      properties.setProperty(SUBSTORE_NORMALIZED_SHEET_PROPERTY_, normalizationKey);
    }
    sheet.setFrozenRows(1);
    substoreRequestDataSheet_ = sheet;
    return sheet;
  }

  var values = sheet.getRange(1, 1, sheet.getLastRow(), lastColumn).getValues();
  var indexByHeader = {};
  existingHeaders.forEach(function (header, index) { indexByHeader[header] = index; });
  var get = function (row, header) {
    var index = indexByHeader[header];
    return index === undefined ? '' : row[index];
  };
  var migratedRows = values.slice(1).filter(function (row) {
    return row.some(function (value) { return value !== '' && value !== null; });
  }).map(function (row) {
    var d365Code = substoreText_(get(row, 'd365Code'));
    var fileNo = substoreNormalizeFileNo_(get(row, 'fileNo')) ||
      substoreExtractFileNo_(get(row, 'product'), d365Code);
    var itemGroup = substoreExtractTextAfterBracket_(get(row, 'itemGroup'));
    var storageArea = substoreNormalizeStorageArea_(get(row, 'storageArea'));
    var lotNumber = substoreText_(get(row, 'lotNumber'));
    return [
      fileNo, itemGroup, storageArea, lotNumber, get(row, 'quantity'),
      d365Code, substoreText_(get(row, 'subcon')).toUpperCase(),
      get(row, 'recordedBy'), get(row, 'recordedAt'),
      substoreKey_([d365Code, storageArea, lotNumber]),
      get(row, 'actFileNo'), get(row, 'actSubcon'), get(row, 'actRack'), get(row, 'actLot'), get(row, 'actQty'), get(row, 'actPackage'), get(row, 'delta'),
      get(row, 'importBatchId'), get(row, 'importedAt'), get(row, 'sourceFileName'), get(row, 'verificationAnswer'), get(row, 'actPrd')
    ];
  });

  sheet.clearContents();
  // Remove legacy raw-WMS columns so the sheet itself remains compact too.
  if (lastColumn > SUBSTORE_DATA_HEADERS_.length) {
    sheet.deleteColumns(SUBSTORE_DATA_HEADERS_.length + 1, lastColumn - SUBSTORE_DATA_HEADERS_.length);
  }
  substoreWriteDataHeaders_(sheet);
  if (migratedRows.length) {
    sheet.getRange(2, 1, migratedRows.length, SUBSTORE_DATA_HEADERS_.length).setValues(migratedRows);
    sheet.getRange(2, 5, migratedRows.length, 1).setNumberFormat('#,##0.00');
  }
  SpreadsheetApp.flush();
  properties.setProperty(SUBSTORE_NORMALIZED_SHEET_PROPERTY_, normalizationKey);
  substoreBumpVersion_();
  substoreRequestDataSheet_ = sheet;
  return sheet;
}

function substoreWriteDataHeaders_(sheet) {
  sheet.getRange(1, 1, 1, SUBSTORE_DATA_HEADERS_.length).setValues([SUBSTORE_DATA_HEADERS_]);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, SUBSTORE_DATA_HEADERS_.length)
    .setFontWeight('bold')
    .setBackground('#f3f4f6');
  sheet.autoResizeColumns(1, SUBSTORE_DATA_HEADERS_.length);
}

function substoreEnsureSheet_(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#f3f4f6');
    sheet.autoResizeColumns(1, headers.length);
    return sheet;
  }

  var existing = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0]
    .map(function (value) { return String(value || '').trim(); });
  var missing = headers.filter(function (header) { return existing.indexOf(header) === -1; });
  if (missing.length) {
    sheet.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
    sheet.getRange(1, existing.length + 1, 1, missing.length)
      .setFontWeight('bold')
      .setBackground('#f3f4f6');
  }
  sheet.setFrozenRows(1);
  return sheet;
}

function substoreImportSnapshot_(request) {
  var inputRows = Array.isArray(request.rows) ? request.rows : [];
  if (!inputRows.length) {
    return { ok: false, message: 'No import rows supplied' };
  }

  var normalized = substoreNormalizeRows_(inputRows);
  if (normalized.invalidRows.length) {
    return {
      ok: false,
      message: 'Import validation failed',
      invalidRows: normalized.invalidRows.slice(0, 20),
      invalidRowCount: normalized.invalidRows.length
    };
  }
  if (!normalized.rows.length) {
    return { ok: false, message: 'No stock-detail rows with Quantity were found' };
  }

  var importedAt = substoreNow_();
  var batchId = 'SUBSTORE_' + Utilities.formatDate(new Date(), SUBSTORE_TIME_ZONE_, 'yyyyMMdd_HHmmss') + '_' + Utilities.getUuid().slice(0, 8);
  var importedBy = substoreText_(request.importedBy || request.username || 'SYSTEM');
  var sourceFileName = substoreText_(request.sourceFileName || request.fileName || 'Sub-Storeimport.xlsx');
  var lock = LockService.getScriptLock();

  try {
    lock.waitLock(30000);
    var dataSheet = substoreEnsureDataSheet_();
    var mappingResult = substoreApplyFileSubMap_(normalized.rows);
    var recordedMeta = substoreGetRecordedMeta_(dataSheet);
    var previousFound = substoreListRows_().filter(function (row) { return row.sourceFileName === '__FOUND_ON_SITE__'; });
    var incomingKeys = {};
    normalized.rows.forEach(function (row) { incomingKeys[row.recordKey] = row; });
    var conflict = previousFound.find(function (row) {
      var incoming = incomingKeys[row.recordKey];
      return incoming && substoreNormalizeFileNo_(incoming.fileNo) !== substoreNormalizeFileNo_(row.fileNo);
    });
    if (conflict) return { ok:false, message:'WMS import conflicts with a found-on-site record for the same D365 Code, rack and lot but a different File No. Resolve the conflict before importing.' };
    var values = normalized.rows.map(function (row) {
      var existing = recordedMeta[row.recordKey] || {};
      return [
        row.fileNo, row.itemGroup, row.storageArea, row.lotNumber, row.quantity,
        row.d365Code, row.subcon, existing.recordedBy || '', existing.recordedAt || '',
      row.recordKey, substoreValueOrBlank_(existing.actFileNo), substoreValueOrBlank_(existing.actSubcon),
      substoreValueOrBlank_(existing.actRack), substoreValueOrBlank_(existing.actLot),
        substoreValueOrBlank_(existing.actQty), substoreValueOrBlank_(existing.actPackage),
        substoreNumber_(existing.actQty) === null ? '' : substoreNumber_(existing.actQty) - row.quantity, batchId, importedAt, sourceFileName, substoreValueOrBlank_(existing.verificationAnswer), substoreValueOrBlank_(existing.actPrd)
      ];
    });
    previousFound.forEach(function (row) {
      if (!incomingKeys[row.recordKey]) values.push(SUBSTORE_DATA_HEADERS_.map(function (header) { return substoreValueOrBlank_(row[header]); }));
    });

    // A WMS upload is a full current snapshot, so only the previous snapshot
    // is replaced. The import log remains append-only for traceability.
    var lastRow = dataSheet.getLastRow();
    if (lastRow > 1) dataSheet.getRange(2, 1, lastRow - 1, SUBSTORE_DATA_HEADERS_.length).clearContent();
    dataSheet.getRange(2, 1, values.length, SUBSTORE_DATA_HEADERS_.length).setValues(values);
    dataSheet.getRange(2, 5, values.length, 1).setNumberFormat('#,##0.00');

    var logSheet = substoreEnsureSheet_(SUBSTORE_IMPORT_LOG_SHEET_, SUBSTORE_IMPORT_LOG_HEADERS_);
    logSheet.appendRow([
      batchId, importedAt, importedBy, sourceFileName, inputRows.length,
      normalized.rows.length, normalized.totalQuantity, 0,
      'COMPLETED'
    ]);
    logSheet.getRange(logSheet.getLastRow(), 7).setNumberFormat('#,##0.00');

    substoreBumpVersion_();
    return {
      ok: true,
      message: 'Sub-Store snapshot imported successfully',
      batchId: batchId,
      sourceRowCount: inputRows.length,
      savedRowCount: normalized.rows.length,
      totalQuantity: normalized.totalQuantity,
      duplicateRowsMerged: normalized.duplicateRowsMerged,
      mappedSubconRows: mappingResult.mappedRows
    };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreGetD365CompareStatus_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var logRows = substoreRowsFromSheet_(SUBSTORE_D365_COMPARE_LOG_SHEET_, SUBSTORE_D365_COMPARE_LOG_HEADERS_);
  var sources = {};
  ['CHP', 'G1P'].forEach(function (source) {
    var sheet = ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_[source]);
    var latest = logRows.filter(function (row) { return substoreText_(row.source).toUpperCase() === source; }).pop() || {};
    sources[source] = {
      rowCount: sheet ? Math.max(0, sheet.getLastRow() - 1) : 0,
      sourceFileName: latest.sourceFileName || '',
      importedAt: latest.importedAt || ''
    };
  });
  return { ok: true, sources: sources };
}

function substoreImportD365Compare_(request) {
  var chp = substoreParseD365ComparePayload_(request.chp, 'CHP');
  var g1p = substoreParseD365ComparePayload_(request.g1p, 'G1P');
  if (!chp.ok || !g1p.ok) return { ok: false, message: chp.message || g1p.message };

  var importedAt = substoreNow_();
  var importedBy = substoreText_(request.importedBy || request.username || 'SYSTEM');
  var batchId = 'D365_COMPARE_' + Utilities.formatDate(new Date(), SUBSTORE_TIME_ZONE_, 'yyyyMMdd_HHmmss') + '_' + Utilities.getUuid().slice(0, 8);
  var sources = {
    CHP: { payload: chp, sourceFileName: substoreText_(request.chpFileName || 'CHP.xlsx') },
    G1P: { payload: g1p, sourceFileName: substoreText_(request.g1pFileName || 'G1P.xlsx') }
  };
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var logSheet = substoreEnsureSheet_(SUBSTORE_D365_COMPARE_LOG_SHEET_, SUBSTORE_D365_COMPARE_LOG_HEADERS_);
    var resultSources = {};
    PropertiesService.getScriptProperties().setProperty('substore_d365_import_incomplete', '1');
    substoreBumpVersion_();
    ['CHP', 'G1P'].forEach(function (source) {
      var item = sources[source];
      substoreReplaceD365CompareSheet_(ss, source, item.payload);
      logSheet.appendRow([batchId, source, item.sourceFileName, item.payload.rows.length, importedBy, importedAt]);
      resultSources[source] = {
        rowCount: item.payload.rows.length,
        sourceFileName: item.sourceFileName,
        importedAt: importedAt
      };
    });
    PropertiesService.getScriptProperties().deleteProperty('substore_d365_import_incomplete');
    substoreBumpVersion_();
    return { ok: true, message: 'D365 comparison files imported', batchId: batchId, sources: resultSources };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreParseD365ComparePayload_(value, source) {
  var payload = value;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (_) { return { ok: false, message: source + ' payload is invalid' }; }
  }
  if (!payload || !Array.isArray(payload.headers) || !Array.isArray(payload.rows)) {
    return { ok: false, message: source + ' file data is invalid' };
  }
  var headers = payload.headers.map(function (header) { return substoreText_(header); });
  if (!headers.length || headers.some(function (header) { return !header; })) {
    return { ok: false, message: source + ' file has an empty column header' };
  }
  var uniqueHeaders = {};
  for (var i = 0; i < headers.length; i++) {
    var key = headers[i].toUpperCase();
    if (uniqueHeaders[key]) return { ok: false, message: source + ' file has duplicate column headers' };
    uniqueHeaders[key] = true;
  }
  var rows = payload.rows.filter(function (row) { return Array.isArray(row); }).map(function (row) {
    return headers.map(function (_, index) { return substoreD365CompareCell_(row[index]); });
  }).filter(function (row) {
    return row.some(function (value) { return value !== ''; });
  });
  if (!rows.length) return { ok: false, message: source + ' file has no data rows' };
  return { ok: true, headers: headers, rows: rows };
}

function substoreD365CompareCell_(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    // Prevent spreadsheet formula execution from imported workbook cells.
    return /^[=+@]/.test(value) ? "'" + value : value;
  }
  return (typeof value === 'number' || typeof value === 'boolean') ? value : substoreText_(value);
}

function substoreReplaceD365CompareSheet_(ss, source, payload) {
  var sheetName = SUBSTORE_D365_COMPARE_SHEETS_[source];
  var sheet = ss.getSheetByName(sheetName) || ss.insertSheet(sheetName);
  var requiredRows = payload.rows.length + 1;
  if (sheet.getMaxRows() < requiredRows) sheet.insertRowsAfter(sheet.getMaxRows(), requiredRows - sheet.getMaxRows());
  if (sheet.getMaxColumns() < payload.headers.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), payload.headers.length - sheet.getMaxColumns());
  sheet.clearContents();
  sheet.getRange(1, 1, 1, payload.headers.length).setValues([payload.headers]);
  sheet.getRange(1, 1, 1, payload.headers.length).setFontWeight('bold').setBackground('#fef3c7');
  sheet.setFrozenRows(1);
  sheet.getRange(2, 1, payload.rows.length, payload.headers.length).setValues(payload.rows);
}

function substoreNormalizeRows_(inputRows) {
  var map = {};
  var invalidRows = [];
  var totalQuantity = 0;
  var detailCount = 0;

  inputRows.forEach(function (source, index) {
    var row = source || {};
    var quantityRaw = substorePick_(row, ['quantity', 'Quantity', 'จำนวน']);
    var hasQuantity = quantityRaw !== '' && quantityRaw !== null && quantityRaw !== undefined;

    // Master rows in the supplied WMS report have no Quantity and are skipped.
    if (!hasQuantity) return;
    detailCount++;

    var normalized = {
      product: substoreText_(substorePick_(row, ['product', 'Product', 'สินค้า'])),
      d365Code: substoreText_(substorePick_(row, ['d365Code', 'D365 Code', 'รหัส D365'])),
      itemGroup: substoreExtractTextAfterBracket_(substorePick_(row, ['itemGroup', 'Item Group', 'กลุ่มสินค้า'])),
      storageArea: substoreNormalizeStorageArea_(substorePick_(row, ['storageArea', 'Storage Area', 'พื้นที่จัดเก็บ'])),
      lotNumber: substoreText_(substorePick_(row, ['lotNumber', 'Lot Number', 'หมายเลขล๊อต', 'หมายเลขล็อต'])),
      quantity: substoreNumber_(quantityRaw)
    };
    normalized.fileNo = substoreNormalizeFileNo_(substorePick_(row, ['fileNo', 'File No.', 'File No'])) ||
      substoreExtractFileNo_(normalized.product, normalized.d365Code);

    var missing = [];
    if (!normalized.fileNo) missing.push('File No.');
    if (!normalized.d365Code) missing.push('D365 Code');
    if (!normalized.storageArea) missing.push('Storage Area');
    if (!normalized.lotNumber) missing.push('Lot Number');
    if (normalized.quantity === null) missing.push('Quantity');
    if (missing.length) {
      invalidRows.push({ rowNumber: index + 2, missingFields: missing.join(', ') });
      return;
    }

    // These three fields define one current Sub-Store stock position.
    normalized.recordKey = substoreKey_([
      normalized.d365Code, normalized.storageArea, normalized.lotNumber
    ]);

    if (!map[normalized.recordKey]) {
      map[normalized.recordKey] = normalized;
    } else {
      map[normalized.recordKey].quantity += normalized.quantity;
    }
  });

  var rows = Object.keys(map).map(function (key) { return map[key]; });
  rows.forEach(function (row) { totalQuantity += row.quantity; });
  rows.sort(function (a, b) {
    return (a.d365Code + '|' + a.lotNumber + '|' + a.storageArea)
      .localeCompare(b.d365Code + '|' + b.lotNumber + '|' + b.storageArea);
  });

  return {
    rows: rows,
    invalidRows: invalidRows,
    totalQuantity: totalQuantity,
    duplicateRowsMerged: Math.max(0, detailCount - rows.length)
  };
}

function substoreListMonthlySnapshots_() {
  var sheets = SpreadsheetApp.getActiveSpreadsheet().getSheets();
  var latest = {};
  sheets.forEach(function (sheet) {
    var match = sheet.getName().match(/^SSH_(\d{6})_(\d{17})_([a-f0-9]{8})$/i);
    if (!match) return;
    var month = match[1].slice(0, 4) + '-' + match[1].slice(4, 6);
    if (!latest[month] || sheet.getName() > latest[month].sheetName) {
      var meta = JSON.parse(String(sheet.getRange(1, 2).getValue()));
      if (meta.month !== month || meta.complete !== true) throw new Error('Invalid snapshot metadata for ' + month);
      latest[month] = { month:month, sheetName:sheet.getName(), savedAt:meta.savedAt, sourceVersion:meta.sourceVersion, pending:meta.pending, rowCount:meta.rowCount };
    }
  });
  return { ok:true, snapshots:Object.keys(latest).sort().reverse().map(function (month) { return latest[month]; }) };
}

function substoreMonthlySnapshotReadiness_() {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var rows = substoreListRows_();
    var pending = rows.filter(function (row) { return substoreNumber_(row.actQty) === null; }).length;
    var snapshots = substoreListMonthlySnapshots_().snapshots;
    var version = substoreGetVersion_();
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var hasAnyD365 = ['CHP', 'G1P'].some(function (source) { var sheet = ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_[source]); return !!sheet && sheet.getLastRow() > 1; });
    return { ok:true, rowCount:rows.length, pending:pending, version:version,
      savedCurrent:snapshots.some(function (item) { return String(item.sourceVersion) === String(version); }),
      hasAnyD365:hasAnyD365, hasD365Balances:substoreGetD365Balances_() !== null, snapshots:snapshots };
  } finally { try { lock.releaseLock(); } catch (_) {} }
}

function substoreSaveMonthlySnapshot_(request) {
  var month = substoreText_(request.month);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { ok:false, message:'Select a valid month.' };
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var version = substoreGetVersion_();
    if (String(request.expectedVersion || '') !== String(version)) return { ok:false, message:'Current data changed. Review the status and try again.' };
    var existing = substoreListMonthlySnapshots_().snapshots.some(function (item) { return item.month === month; });
    if (existing && String(request.confirmOverwrite) !== 'true') return { ok:false, message:'A snapshot already exists for this month. Confirmation is required.' };
    var inventory = substoreListRows_();
    if (!inventory.length) return { ok:false, message:'There is no inventory data to save.' };
    var pending = inventory.filter(function (row) { return substoreNumber_(row.actQty) === null; }).length;
    var balances = substoreGetD365Balances_();
    if ((pending || balances === null) && String(request.confirmIncomplete) !== 'true') return { ok:false, message:'Inventory is incomplete or D365 data is missing. Confirmation is required.' };
    var meta = { month:month, complete:true, savedAt:substoreNow_(), sourceVersion:version, rowCount:inventory.length, pending:pending, hasBalances:balances !== null };
    var records = [['META', JSON.stringify(meta)]];
    inventory.forEach(function (row) { records.push(['WMS', JSON.stringify(row)]); });
    if (balances !== null) Object.keys(balances).forEach(function (code) { records.push(['BAL', JSON.stringify([code, balances[code]])]); });
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var oldArchives = ss.getSheets().filter(function (sheet) {
      var match = sheet.getName().match(/^SSH_(\d{6})_\d{17}_[a-f0-9]{8}$/i);
      return !!match && match[1] === month.replace('-', '');
    });
    ['CHP', 'G1P'].forEach(function (source) {
      var sheet = ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_[source]);
      if (!sheet || !sheet.getLastRow()) return;
      sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues().forEach(function (row) { records.push([source, JSON.stringify(row)]); });
    });
    if (records.some(function (row) { return row[1].length > 49000; })) throw new Error('A record is too large to archive safely.');
    var id = Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    var archive = ss.insertSheet('SST_' + id);
    if (archive.getMaxRows() < records.length) archive.insertRowsAfter(archive.getMaxRows(), records.length - archive.getMaxRows());
    archive.getRange(1, 1, records.length, 2).setValues(records);
    SpreadsheetApp.flush();
    var written = archive.getRange(1, 1, records.length, 2).getValues();
    if (written.length !== records.length || written.some(function (row, index) {
      return row[0] !== records[index][0] || row[1] !== records[index][1];
    })) throw new Error('Snapshot verification failed. Previous snapshots were retained.');
    archive.setName('SSH_' + month.replace('-', '') + '_' + Utilities.formatDate(new Date(), SUBSTORE_TIME_ZONE_, 'yyyyMMddHHmmssSSS') + '_' + id);
    SpreadsheetApp.flush();
    var latest = substoreListMonthlySnapshots_().snapshots.filter(function (item) { return item.month === month; })[0];
    if (!latest || latest.sheetName !== archive.getName()) throw new Error('The new snapshot could not be verified as the latest. Previous snapshots were retained.');
    var cleanupErrors = 0;
    oldArchives.forEach(function (oldSheet) {
      try { ss.deleteSheet(oldSheet); } catch (_) { cleanupErrors++; }
    });
    try { SpreadsheetApp.flush(); } catch (_) { cleanupErrors++; }
    return { ok:true, month:month, rowCount:inventory.length, pending:pending, savedAt:meta.savedAt, cleanupErrors:cleanupErrors };
  } finally { try { lock.releaseLock(); } catch (_) {} }
}

function substoreGetMonthlySnapshot_(request) {
  var month = substoreText_(request.month);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { ok:false, message:'Select a valid month.' };
  var entry = substoreListMonthlySnapshots_().snapshots.filter(function (item) { return item.month === month; })[0];
  if (!entry) return { ok:false, message:'No snapshot exists for this month.' };
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(entry.sheetName);
  var values = sheet.getRange(1, 1, sheet.getLastRow(), 2).getValues();
  var meta = JSON.parse(String(values[0][1]));
  var rows = [], balances = meta.hasBalances ? Object.create(null) : null;
  values.slice(1).forEach(function (row) {
    if (row[0] === 'WMS') rows.push(JSON.parse(String(row[1])));
    if (row[0] === 'BAL' && balances !== null) { var item = JSON.parse(String(row[1])); balances[item[0]] = item[1]; }
  });
  if (rows.length !== meta.rowCount) throw new Error('Snapshot is incomplete; data was not displayed.');
  return { ok:true, rows:rows, rowCount:rows.length, d365Balances:balances, month:month, savedAt:meta.savedAt, version:meta.sourceVersion };
}

function substoreGetSnapshot_() {
  var version = substoreGetVersion_();
  var cache = CacheService.getScriptCache();
  var cacheKey = 'substore:snapshot:v4:' + version;
  var cached = cache.get(cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (_) {}
  }

  var rows = substoreListRows_();
  var totalQuantity = rows.reduce(function (sum, row) { return sum + (Number(row.quantity) || 0); }, 0);
  var result = { ok: true, rows: rows, rowCount: rows.length, totalQuantity: totalQuantity, d365Balances: substoreGetD365Balances_(), version: version };
  substorePutCache_(cache, cacheKey, result, 60);
  return result;
}

function substoreGetD365Balances_() {
  if (PropertiesService.getScriptProperties().getProperty('substore_d365_import_incomplete')) return null;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var totals = Object.create(null);
  var sources = ['CHP', 'G1P'];
  for (var i = 0; i < sources.length; i++) {
    var sheet = ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_[sources[i]]);
    if (!sheet || sheet.getLastRow() < 2) return null;
    var values = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
    var headers = values[0].map(function (value) { return substoreText_(value).toUpperCase(); });
    var itemIndex = headers.indexOf('ITEM NUMBER');
    var balanceIndex = headers.indexOf('BALANCE');
    if (itemIndex < 0 || balanceIndex < 0) return null;
    for (var j = 1; j < values.length; j++) {
      var code = substoreText_(values[j][itemIndex]).toUpperCase();
      var balance = substoreNumber_(values[j][balanceIndex]);
      if (!code || balance === null) return null;
      totals[code] = (totals[code] || 0) + balance;
    }
  }
  return totals;
}

function substoreListRows_() {
  var sheet = substoreEnsureDataSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(1, 1, lastRow, SUBSTORE_DATA_HEADERS_.length).getValues();
  var headers = values[0];
  return values.slice(1).filter(function (row) {
    return row.some(function (value) { return value !== '' && value !== null; });
  }).map(function (row) {
    var item = {};
    headers.forEach(function (header, index) { item[header] = row[index]; });
    return item;
  });
}

function substoreClearSnapshot_(request) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = substoreEnsureDataSheet_();
    var lastRow = sheet.getLastRow();
    var deletedRows = Math.max(0, lastRow - 1);
    if (deletedRows) sheet.getRange(2, 1, deletedRows, SUBSTORE_DATA_HEADERS_.length).clearContent();
    substoreBumpVersion_();
    return { ok: true, message: 'Sub-Store snapshot cleared', deletedRows: deletedRows };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreClearD365Compare_(request) {
  var source = substoreText_(request.source).toUpperCase();
  if (source !== 'CHP' && source !== 'G1P') return { ok: false, message: 'Invalid D365 source' };
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_[source]);
    var count = sheet ? Math.max(0, sheet.getLastRow() - 1) : 0;
    if (count) sheet.getRange(2, 1, count, sheet.getLastColumn()).clearContent();
    substoreBumpVersion_();
    return { ok: true, source: source, deletedRows: count };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreClearAllDatasets_() {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    lock.waitLock(30000);
    locked = true;
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheets = [substoreEnsureDataSheet_(), ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_.CHP), ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_.G1P)];
    var deleted = 0;
    sheets.forEach(function (sheet) {
      if (!sheet) return;
      var count = Math.max(0, sheet.getLastRow() - 1);
      if (count) sheet.getRange(2, 1, count, sheet.getLastColumn()).clearContent();
      deleted += count;
    });
    return { ok: true, deletedRows: deleted };
  } catch (err) {
    return { ok: false, message: 'Deletion may be incomplete. Refresh and check each dataset before retrying: ' + String(err && err.message ? err.message : err) };
  } finally {
    if (locked) {
      try { substoreBumpVersion_(); } finally { lock.releaseLock(); }
    }
  }
}

function substoreListUsers_() {
  return {
    ok: true,
    rows: substoreRowsFromSheet_(SUBSTORE_USERS_SHEET_, SUBSTORE_USER_HEADERS_).map(function (row) {
      return {
        username: row.username,
        isActive: row.isActive,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      };
    })
  };
}

function substoreAuthenticateUser_(request) {
  var username = substoreAuthenticateRequest_(request);
  return username
    ? { ok: true, username: username }
    : { ok: false, message: 'Invalid username or password' };
}

function substoreGetPrdComparisonSources_(request) {
  var month = substoreText_(request.month), ss = SpreadsheetApp.getActiveSpreadsheet();
  var sources = { CHP:[], G1P:[] }, unavailable = [];
  if (month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { ok:false, message:'Invalid month.' };
    var entry = substoreListMonthlySnapshots_().snapshots.filter(function (item) { return item.month === month; })[0];
    if (!entry) return { ok:false, message:'No snapshot exists for this month.' };
    var archive = ss.getSheetByName(entry.sheetName);
    archive.getRange(1, 1, archive.getLastRow(), 2).getValues().forEach(function (row) {
      if (sources[row[0]]) sources[row[0]].push(JSON.parse(String(row[1])));
    });
  } else {
    if (PropertiesService.getScriptProperties().getProperty('substore_d365_import_incomplete')) return { ok:false, message:'D365 import is incomplete.' };
    ['CHP', 'G1P'].forEach(function (site) {
      var sheet = ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_[site]);
      if (sheet && sheet.getLastRow() > 1) sources[site] = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
    });
  }
  var options = [];
  ['CHP', 'G1P'].forEach(function (site) {
    var values = sources[site];
    if (values.length < 2) { unavailable.push(site); return; }
    var headers = values[0].map(function (value) { return substoreText_(value).toUpperCase(); });
    var item = headers.indexOf('ITEM NUMBER'), prod = headers.indexOf('PROD ID'), qty = headers.indexOf('QUANTITY');
    if (item < 0 || prod < 0 || qty < 0) { unavailable.push(site); return; }
    values.slice(1).forEach(function (row) {
      var code = substoreText_(row[item]).toUpperCase(), id = substoreText_(row[prod]);
      if (code && id) options.push({ site:site, code:code, prodId:id, quantity:substoreNumber_(row[qty]) });
    });
  });
  return { ok:true, options:options, unavailableSites:unavailable };
}

function substoreGetPrdOptions_(request) {
  if (!substoreAuthenticateRequest_(request)) return { ok:false, message:'Invalid username or password' };
  var item = substoreText_(request.itemNumber).toUpperCase();
  if (!item) return { ok:false, message:'D365 Code is required' };
  if (PropertiesService.getScriptProperties().getProperty('substore_d365_import_incomplete')) return { ok:false, message:'D365 import is incomplete. Ask the administrator to reimport both files.' };
  var ss = SpreadsheetApp.getActiveSpreadsheet(), options = [], unavailable = [];
  ['CHP', 'G1P'].forEach(function (source) {
    var sheet = ss.getSheetByName(SUBSTORE_D365_COMPARE_SHEETS_[source]);
    if (!sheet || sheet.getLastRow() < 2) { unavailable.push(source); return; }
    var values = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
    var headers = values[0].map(function (value) { return substoreText_(value).toUpperCase(); });
    var itemIndex = headers.indexOf('ITEM NUMBER'), prodIndex = headers.indexOf('PROD ID'), qtyIndex = headers.indexOf('QUANTITY');
    if (itemIndex < 0 || prodIndex < 0 || qtyIndex < 0) { unavailable.push(source); return; }
    values.slice(1).forEach(function (row) {
      if (substoreText_(row[itemIndex]).toUpperCase() !== item) return;
      var prodId = substoreText_(row[prodIndex]);
      if (!prodId) return;
      options.push({ site:source, prodId:prodId, quantity:substoreNumber_(row[qtyIndex]) });
    });
  });
  return { ok:true, itemNumber:item, options:options, unavailableSites:unavailable };
}

function substoreGetMobileSnapshot_(request) {
  var username = substoreAuthenticateRequest_(request);
  if (!username) return { ok: false, message: 'Invalid username or password' };
  var version = substoreGetVersion_();
  var rows = substoreListRows_().map(function (row) {
    return {
      fileNo: row.fileNo,
      subcon: row.subcon,
      storageArea: row.storageArea,
      lotNumber: row.lotNumber,
      quantity: row.quantity,
      d365Code: row.d365Code,
      actFileNo: row.actFileNo,
      actSubcon: row.actSubcon,
      actRack: row.actRack,
      actLot: row.actLot,
      actQty: row.actQty,
      actPackage: row.actPackage,
      delta: row.delta,
      recordKey: row.recordKey,
      recordedBy: row.recordedBy,
      recordedAt: row.recordedAt,
      verificationAnswer: row.verificationAnswer,
      actPrd: row.actPrd,
      sourceFileName: row.sourceFileName,
      revision: substoreRecordRevision_(row)
    };
  });
  return { ok: true, username: username, rows: rows, rowCount: rows.length, version: version };
}

function substoreRecordRevision_(row) {
  return substoreHashPassword_(JSON.stringify(SUBSTORE_DATA_HEADERS_.map(function (key) {
    var value = row[key];
    return value instanceof Date ? value.toISOString() : value == null ? '' : String(value);
  })));
}

function substoreCreateFoundActual_(request) {
  var username = substoreAuthenticateRequest_(request);
  if (!username) return { ok:false, message:'Invalid username or password' };
  var fileNo = substoreNormalizeFileNo_(request.fileNo), rack = substoreNormalizeStorageArea_(request.actRack), lot = substoreText_(request.actLot);
  var code = substoreText_(request.d365Code).toUpperCase(), qty = substoreNumber_(request.actQty), pack = substoreText_(request.actPackage);
  var match = pack.match(/^\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*x\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*\+\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*$/i);
  if (!fileNo || !rack || !lot || !code || qty === null || qty < 0 || !match || Math.abs(Number(match[1]) * Number(match[2]) + Number(match[3]) - qty) > 1e-9 * Math.max(1, Math.abs(qty))) return { ok:false, message:'Invalid file, rack, lot, or Actual package.' };
  var prds;
  try { prds = JSON.parse(String(request.actPrd || '[]')); } catch (_) { return { ok:false, message:'Invalid PRD selections.' }; }
  if (!Array.isArray(prds) || prds.length > 200) return { ok:false, message:'Invalid PRD selections.' };
  var seen = {}, invalid = false;
  var clean = prds.map(function (p) {
    var site = substoreText_(p && p.site).toUpperCase(), prod = substoreText_(p && p.prodId), actual = substoreNumber_(p && p.actQuantity);
    var sourceQty = p && p.quantity !== null && p.quantity !== '' && p.quantity !== undefined ? substoreNumber_(p.quantity) : null;
    var id = site + '||' + prod.toUpperCase();
    if (['CHP','G1P'].indexOf(site) < 0 || !prod || prod.length > 100 || actual === null || actual < 0 || seen[id] || (p && p.quantity !== null && p.quantity !== '' && p.quantity !== undefined && sourceQty === null)) invalid = true;
    seen[id] = true;
    return { site:site, prodId:prod, quantity:sourceQty, actQuantity:actual };
  });
  var encoded = JSON.stringify(clean);
  if (invalid || encoded.length > 49000) return { ok:false, message:'Invalid PRD selections.' };
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = substoreEnsureDataSheet_(), rows = substoreListRows_();
    if (rows.some(function (row) { return substoreNormalizeStorageArea_(row.storageArea) === rack; })) return { ok:false, code:'RECORD_CHANGED', message:'This location now contains a record. Reload before continuing.' };
    var matches = rows.filter(function (row) { return substoreNormalizeFileNo_(row.fileNo) === fileNo && substoreText_(row.d365Code).toUpperCase() === code; });
    var subcons = {};
    matches.forEach(function (row) { var sub = substoreText_(row.subcon).toUpperCase(); if (sub) subcons[sub] = true; });
    var names = Object.keys(subcons);
    if (!matches.length || names.length !== 1) return { ok:false, message:'File No., D365 Code or Subcon is unavailable or ambiguous. Contact the administrator.' };
    var key = substoreKey_([code, rack, lot]);
    if (rows.some(function (row) { return substoreText_(row.recordKey) === key; })) return { ok:false, code:'RECORD_CHANGED', message:'This record already exists. Reload before continuing.' };
    var now = substoreNow_(), record = [fileNo, '', rack, lot, '', code, names[0], username, now, key, fileNo, names[0], rack, lot, qty, pack, '', '', now, '__FOUND_ON_SITE__', 'NO', encoded];
    sheet.appendRow(record); SpreadsheetApp.flush(); substoreBumpVersion_();
    return { ok:true, message:'Found on site saved.' };
  } finally { try { lock.releaseLock(); } catch (_) {} }
}

function substoreSaveActual_(request) {
  var username = substoreAuthenticateRequest_(request);
  if (!username) return { ok: false, message: 'Invalid username or password' };

  var recordKey = substoreText_(request.recordKey);
  var actRack = substoreText_(request.actRack);
  var actLot = substoreText_(request.actLot);
  var actPackage = substoreText_(request.actPackage);
  var actQty = substoreNumber_(request.actQty);
  if (!recordKey || !actRack || !actLot || !actPackage || actQty === null) {
    return { ok: false, message: 'Record, Act Rack, Act Lot, Act Package, and Act Qty are required' };
  }
  var packageMatch = actPackage.match(/^\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*x\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*\+\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*$/i);
  if (!packageMatch || actQty < 0) return { ok:false, message:'Act Package and Act Qty must be valid non-negative numbers.' };
  var packageTotal = Number(packageMatch[1]) * Number(packageMatch[2]) + Number(packageMatch[3]);
  if (!isFinite(packageTotal) || Math.abs(packageTotal - actQty) > 1e-9 * Math.max(1, Math.abs(packageTotal), Math.abs(actQty))) {
    return { ok:false, message:'Act Qty must match Act Package A x B + C.' };
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = substoreEnsureDataSheet_();
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return { ok: false, message: 'No Sub-Store data found' };
    var values = sheet.getRange(1, 1, lastRow, SUBSTORE_DATA_HEADERS_.length).getValues();
    var headers = values[0];
    var keyIndex = headers.indexOf('recordKey');
    var fileNoIndex = headers.indexOf('fileNo');
    var subconIndex = headers.indexOf('subcon');
    var actFileNoIndex = headers.indexOf('actFileNo');
    var actSubconIndex = headers.indexOf('actSubcon');
    var storageAreaIndex = headers.indexOf('storageArea');
    var lotNumberIndex = headers.indexOf('lotNumber');
    var quantityIndex = headers.indexOf('quantity');
    var actRackIndex = headers.indexOf('actRack');
    var actLotIndex = headers.indexOf('actLot');
    var actQtyIndex = headers.indexOf('actQty');
    var actPackageIndex = headers.indexOf('actPackage');
    var deltaIndex = headers.indexOf('delta');
    var recordedByIndex = headers.indexOf('recordedBy');
    var recordedAtIndex = headers.indexOf('recordedAt');
    var rowIndex = -1;
    for (var i = 1; i < values.length; i++) {
      if (substoreText_(values[i][keyIndex]) === recordKey) {
        rowIndex = i;
        break;
      }
    }
    if (rowIndex === -1) return { ok: false, message: 'The selected record no longer exists. Reload and try again.' };
    var existingRecord = {};
    headers.forEach(function (header, index) { existingRecord[header] = values[rowIndex][index]; });
    if (!request.expectedRevision || String(request.expectedRevision) !== substoreRecordRevision_(existingRecord)) {
      return { ok: false, code: 'RECORD_CHANGED', message: 'This record has changed. Return to the rack and reload before saving.' };
    }

    if (Object.prototype.hasOwnProperty.call(request, 'actPrd')) {
      var selectedPrd;
      try { selectedPrd = JSON.parse(String(request.actPrd)); } catch (_) { return { ok:false, message:'PRD selections are invalid.' }; }
      if (!Array.isArray(selectedPrd) || selectedPrd.length > 200) return { ok:false, message:'PRD selections are invalid.' };
      var seenPrd = {}, cleanPrd = [], prdInvalid = false;
      selectedPrd.forEach(function (entry) {
        var site = substoreText_(entry && entry.site).toUpperCase(), prodId = substoreText_(entry && entry.prodId);
        var quantity = entry && entry.quantity !== null && entry.quantity !== '' && entry.quantity !== undefined ? substoreNumber_(entry.quantity) : null;
        var actual = entry ? substoreNumber_(entry.actQuantity) : null;
        var key = site + '||' + prodId.toUpperCase();
        if (['CHP','G1P'].indexOf(site) < 0 || !prodId || prodId.length > 100 || actual === null || actual < 0 || seenPrd[key] || (entry.quantity !== null && entry.quantity !== '' && entry.quantity !== undefined && quantity === null)) { prdInvalid = true; return; }
        seenPrd[key] = true;
        cleanPrd.push({ site:site, prodId:prodId, quantity:quantity, actQuantity:actual });
      });
      var encodedPrd = JSON.stringify(cleanPrd);
      if (prdInvalid || encodedPrd.length > 49000) return { ok:false, message:'Each PRD requires a unique site and Prod Id, and a valid non-negative Prod Act Quantity.' };
      values[rowIndex][headers.indexOf('actPrd')] = encodedPrd;
    }

    var editRecord = String(request.editRecord || '').toUpperCase() === 'TRUE';
    var notFound = String(request.notFound || '').toUpperCase() === 'TRUE';
    if (notFound && (actQty !== 0 || String(request.actPrd || '') !== '[]')) return { ok:false, message:'No stock requires zero Actual quantity and no PRD selections.' };
    if (notFound && substoreText_(actLot) !== substoreText_(values[rowIndex][lotNumberIndex])) return { ok:false, message:'No stock must retain the WMS lot.' };
    values[rowIndex][headers.indexOf('verificationAnswer')] = notFound ? 'NOT_FOUND' : editRecord ? 'NO' : 'YES';
    if (notFound) {
      values[rowIndex][actFileNoIndex] = substoreNormalizeFileNo_(values[rowIndex][fileNoIndex]) || substoreText_(values[rowIndex][fileNoIndex]);
      values[rowIndex][actSubconIndex] = substoreText_(values[rowIndex][subconIndex]).toUpperCase();
    } else if (editRecord) {
      var actFileNo = substoreNormalizeFileNo_(request.fileNo);
      var actSubcon = substoreText_(request.subcon).toUpperCase();
      if (values[rowIndex][headers.indexOf('sourceFileName')] === '__FOUND_ON_SITE__' && actFileNo !== substoreNormalizeFileNo_(values[rowIndex][fileNoIndex])) return { ok:false, message:'File No. cannot be changed for a found-on-site record.' };
      // Storage Area is a fixed WMS identifier and must not be changed by an Actual entry.
      var storageArea = substoreNormalizeStorageArea_(values[rowIndex][storageAreaIndex]);
      if (!actFileNo || !actSubcon || !storageArea || !actLot) {
        return { ok: false, message: 'Actual File No., Subcon, Storage Area and Lot Number are required' };
      }
      values[rowIndex][actFileNoIndex] = actFileNo;
      values[rowIndex][actSubconIndex] = actSubcon;
    } else {
      // A confirmed WMS record uses its source File No. and Subcon as the Actual values.
      values[rowIndex][actFileNoIndex] = substoreNormalizeFileNo_(values[rowIndex][fileNoIndex]) || substoreText_(values[rowIndex][fileNoIndex]);
      values[rowIndex][actSubconIndex] = substoreText_(values[rowIndex][subconIndex]).toUpperCase();
    }

    var systemQty = substoreNumber_(values[rowIndex][quantityIndex]);
    var foundRecord = values[rowIndex][headers.indexOf('sourceFileName')] === '__FOUND_ON_SITE__';
    if (systemQty === null && !foundRecord) return { ok: false, message: 'System quantity is invalid for this record' };
    if (substoreNormalizeStorageArea_(actRack) !== substoreNormalizeStorageArea_(values[rowIndex][storageAreaIndex])) return { ok: false, message: 'Actual Rack must match the selected storage area' };
    var delta = systemQty === null ? '' : actQty - systemQty;
    values[rowIndex][actRackIndex] = actRack;
    values[rowIndex][actLotIndex] = actLot;
    values[rowIndex][actQtyIndex] = actQty;
    values[rowIndex][actPackageIndex] = actPackage;
    values[rowIndex][deltaIndex] = delta;
    values[rowIndex][recordedByIndex] = username;
    values[rowIndex][recordedAtIndex] = substoreNow_();
    sheet.getRange(rowIndex + 1, 1, 1, SUBSTORE_DATA_HEADERS_.length).setValues([values[rowIndex]]);
    sheet.getRange(rowIndex + 1, actQtyIndex + 1, 1, 1).setNumberFormat('#,##0.00');
    sheet.getRange(rowIndex + 1, deltaIndex + 1, 1, 1).setNumberFormat('#,##0.00');
    SpreadsheetApp.flush();
    substoreBumpVersion_();
    var savedRecord = {};
    headers.forEach(function (header, index) { savedRecord[header] = values[rowIndex][index]; });
    return {
      ok: true,
      message: 'Actual inventory saved',
      delta: delta,
      recordKey: values[rowIndex][keyIndex],
      fileNo: values[rowIndex][headers.indexOf('fileNo')],
      subcon: values[rowIndex][headers.indexOf('subcon')],
      actFileNo: values[rowIndex][actFileNoIndex],
      actSubcon: values[rowIndex][actSubconIndex],
      storageArea: values[rowIndex][storageAreaIndex],
      lotNumber: values[rowIndex][lotNumberIndex],
      quantity: values[rowIndex][quantityIndex],
      recordedAt: values[rowIndex][recordedAtIndex],
      verificationAnswer: values[rowIndex][headers.indexOf('verificationAnswer')],
      actPrd: values[rowIndex][headers.indexOf('actPrd')],
      revision: substoreRecordRevision_(savedRecord)
    };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreAuthenticateRequest_(request) {
  var username = substoreText_(request.username).toUpperCase();
  var password = String(request.password || '');
  if (!username || !password) return '';
  var expectedHash = substoreHashPassword_(password);
  var user = substoreRowsFromSheet_(SUBSTORE_USERS_SHEET_, SUBSTORE_USER_HEADERS_).find(function (row) {
    return substoreText_(row.username).toUpperCase() === username &&
      substoreText_(row.passwordHash) === expectedHash &&
      substoreText_(row.isActive).toUpperCase() !== 'FALSE';
  });
  return user ? username : '';
}

function substoreUpsertUser_(request) {
  var username = substoreText_(request.username).toUpperCase();
  var password = String(request.password || '');
  if (!username) return { ok: false, message: 'Username is required' };

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = substoreEnsureSheet_(SUBSTORE_USERS_SHEET_, SUBSTORE_USER_HEADERS_);
    var rows = substoreRowsFromSheet_(SUBSTORE_USERS_SHEET_, SUBSTORE_USER_HEADERS_);
    var existingIndex = rows.findIndex(function (row) { return String(row.username || '').toUpperCase() === username; });
    if (existingIndex === -1 && !password) return { ok: false, message: 'Password is required for a new user' };

    var now = substoreNow_();
    var existing = existingIndex === -1 ? null : rows[existingIndex];
    var record = [
      username,
      password ? substoreHashPassword_(password) : existing.passwordHash,
      '',
      String(request.isActive || (existing && existing.isActive) || 'TRUE').toUpperCase() !== 'FALSE' ? 'TRUE' : 'FALSE',
      existing ? existing.createdAt : now,
      now
    ];
    if (existingIndex === -1) sheet.appendRow(record);
    else sheet.getRange(existingIndex + 2, 1, 1, SUBSTORE_USER_HEADERS_.length).setValues([record]);
    return { ok: true, message: 'User saved', username: username };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreDeleteUser_(request) {
  var username = substoreText_(request.username).toUpperCase();
  if (!username) return { ok: false, message: 'Username is required' };

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = substoreEnsureSheet_(SUBSTORE_USERS_SHEET_, SUBSTORE_USER_HEADERS_);
    var rows = substoreRowsFromSheet_(SUBSTORE_USERS_SHEET_, SUBSTORE_USER_HEADERS_);
    var index = rows.findIndex(function (row) { return String(row.username || '').toUpperCase() === username; });
    if (index === -1) return { ok: false, message: 'User not found' };
    sheet.deleteRow(index + 2);
    return { ok: true, message: 'User deleted' };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreListFileSubMap_() {
  return { ok: true, rows: substoreRowsFromSheet_(SUBSTORE_FILE_SUB_MAP_SHEET_, SUBSTORE_FILE_SUB_MAP_HEADERS_) };
}

function substoreUpsertFileSubMap_(request) {
  var fileNo = substoreNormalizeFileNo_(request.fileNo);
  var subcon = substoreText_(request.subcon).toUpperCase();
  if (!fileNo || !subcon) return { ok: false, message: 'File No. and Subcon are required' };

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = substoreEnsureSheet_(SUBSTORE_FILE_SUB_MAP_SHEET_, SUBSTORE_FILE_SUB_MAP_HEADERS_);
    var rows = substoreRowsFromSheet_(SUBSTORE_FILE_SUB_MAP_SHEET_, SUBSTORE_FILE_SUB_MAP_HEADERS_);
    var index = rows.findIndex(function (row) { return substoreNormalizeFileNo_(row.fileNo) === fileNo; });
    var record = [fileNo, subcon, substoreNow_()];
    if (index === -1) sheet.appendRow(record);
    else sheet.getRange(index + 2, 1, 1, SUBSTORE_FILE_SUB_MAP_HEADERS_.length).setValues([record]);
    var remappedRows = substoreRefreshSnapshotMapping_(fileNo, subcon);
    substoreBumpVersion_();
    return { ok: true, message: 'File + Sub mapping saved', fileNo: fileNo, subcon: subcon, remappedRows: remappedRows };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreDeleteFileSubMap_(request) {
  var fileNo = substoreNormalizeFileNo_(request.fileNo);
  if (!fileNo) return { ok: false, message: 'File No. is required' };

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var sheet = substoreEnsureSheet_(SUBSTORE_FILE_SUB_MAP_SHEET_, SUBSTORE_FILE_SUB_MAP_HEADERS_);
    var rows = substoreRowsFromSheet_(SUBSTORE_FILE_SUB_MAP_SHEET_, SUBSTORE_FILE_SUB_MAP_HEADERS_);
    var index = rows.findIndex(function (row) { return substoreNormalizeFileNo_(row.fileNo) === fileNo; });
    if (index === -1) return { ok: false, message: 'File + Sub mapping not found' };
    sheet.deleteRow(index + 2);
    var remappedRows = substoreRefreshSnapshotMapping_(fileNo, '');
    substoreBumpVersion_();
    return { ok: true, message: 'File + Sub mapping deleted', remappedRows: remappedRows };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function substoreApplyFileSubMap_(rows) {
  var map = {};
  substoreRowsFromSheet_(SUBSTORE_FILE_SUB_MAP_SHEET_, SUBSTORE_FILE_SUB_MAP_HEADERS_).forEach(function (row) {
    var fileNo = substoreNormalizeFileNo_(row.fileNo);
    if (fileNo) map[fileNo] = substoreText_(row.subcon).toUpperCase();
  });
  var mappedRows = 0;
  rows.forEach(function (row) {
    row.fileNo = substoreNormalizeFileNo_(row.fileNo) || substoreExtractFileNo_(row.product, row.d365Code);
    row.subcon = row.fileNo && map[row.fileNo] ? map[row.fileNo] : '';
    if (row.subcon) mappedRows++;
  });
  return { mappedRows: mappedRows };
}

function substoreRefreshSnapshotMapping_(fileNo, subcon) {
  var sheet = substoreEnsureDataSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  var values = sheet.getRange(1, 1, lastRow, SUBSTORE_DATA_HEADERS_.length).getValues();
  var headers = values[0];
  var productIndex = headers.indexOf('product');
  var d365Index = headers.indexOf('d365Code');
  var fileNoIndex = headers.indexOf('fileNo');
  var subconIndex = headers.indexOf('subcon');
  if (fileNoIndex === -1 || subconIndex === -1) return 0;

  var changed = 0;
  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    var rowFileNo = substoreNormalizeFileNo_(row[fileNoIndex]) ||
      substoreExtractFileNo_(productIndex === -1 ? '' : row[productIndex], d365Index === -1 ? '' : row[d365Index]);
    if (rowFileNo !== fileNo) continue;
    row[fileNoIndex] = fileNo;
    row[subconIndex] = subcon;
    changed++;
  }
  if (changed) sheet.getRange(2, 1, values.length - 1, SUBSTORE_DATA_HEADERS_.length).setValues(values.slice(1));
  return changed;
}

function substoreGetRecordedMeta_(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return {};
  var values = sheet.getRange(1, 1, lastRow, SUBSTORE_DATA_HEADERS_.length).getValues();
  var headers = values[0];
  var keyIndex = headers.indexOf('recordKey');
  var recordedByIndex = headers.indexOf('recordedBy');
  var recordedAtIndex = headers.indexOf('recordedAt');
  var actRackIndex = headers.indexOf('actRack');
  var actFileNoIndex = headers.indexOf('actFileNo');
  var actSubconIndex = headers.indexOf('actSubcon');
  var actLotIndex = headers.indexOf('actLot');
  var actQtyIndex = headers.indexOf('actQty');
  var actPackageIndex = headers.indexOf('actPackage');
  var deltaIndex = headers.indexOf('delta');
  var verificationAnswerIndex = headers.indexOf('verificationAnswer');
  var actPrdIndex = headers.indexOf('actPrd');
  if (keyIndex === -1 || recordedByIndex === -1 || recordedAtIndex === -1) return {};

  return values.slice(1).reduce(function (meta, row) {
    var key = substoreText_(row[keyIndex]);
    if (key) {
      meta[key] = {
        recordedBy: substoreText_(row[recordedByIndex]),
        recordedAt: row[recordedAtIndex] || '',
        actFileNo: actFileNoIndex === -1 ? '' : substoreText_(row[actFileNoIndex]),
        actSubcon: actSubconIndex === -1 ? '' : substoreText_(row[actSubconIndex]),
        actRack: actRackIndex === -1 ? '' : substoreText_(row[actRackIndex]),
        actLot: actLotIndex === -1 ? '' : substoreText_(row[actLotIndex]),
        actQty: actQtyIndex === -1 ? '' : row[actQtyIndex],
        actPackage: actPackageIndex === -1 ? '' : substoreText_(row[actPackageIndex]),
        delta: deltaIndex === -1 ? '' : row[deltaIndex],
        verificationAnswer: verificationAnswerIndex === -1 ? '' : substoreText_(row[verificationAnswerIndex]),
        actPrd: actPrdIndex === -1 ? '' : substoreText_(row[actPrdIndex])
      };
    }
    return meta;
  }, {});
}

function substoreRowsFromSheet_(name, headers) {
  var sheet = substoreEnsureSheet_(name, headers);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(1, 1, lastRow, headers.length).getValues();
  return values.slice(1).filter(function (row) {
    return row.some(function (value) { return value !== '' && value !== null; });
  }).map(function (row) {
    var item = {};
    headers.forEach(function (header, index) { item[header] = row[index]; });
    return item;
  });
}

function substorePick_(row, keys) {
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    if (Object.prototype.hasOwnProperty.call(row, key)) return row[key];
  }
  return '';
}

function substoreText_(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

function substoreValueOrBlank_(value) {
  return value === null || value === undefined ? '' : value;
}

function substoreNumber_(value) {
  if (typeof value === 'number') return isFinite(value) ? value : null;
  var text = substoreText_(value).replace(/,/g, '');
  if (!text) return null;
  var number = Number(text);
  return isFinite(number) ? number : null;
}

function substoreKey_(parts) {
  return parts.map(function (part) {
    return substoreText_(part).toUpperCase().replace(/\s+/g, ' ');
  }).join('||');
}

function substoreNormalizeFileNo_(value) {
  var text = substoreText_(value).toUpperCase().replace(/\s+/g, '');
  var match = text.match(/^F?(\d{1,4})([A-Z]?)$/);
  if (!match) return '';
  return 'F' + ('0000' + match[1]).slice(-4) + match[2];
}

function substoreExtractFileNo_(product, d365Code) {
  var productMatch = substoreText_(product).toUpperCase().match(/\[(F?\d{1,4}[A-Z]?)\]/);
  if (productMatch) return substoreNormalizeFileNo_(productMatch[1]);

  var d365Match = substoreText_(d365Code).toUpperCase().match(/T(\d{1,4})([A-Z]?)$/);
  return d365Match ? substoreNormalizeFileNo_(d365Match[1] + d365Match[2]) : '';
}

function substoreExtractTextAfterBracket_(value) {
  var text = substoreText_(value);
  var match = text.match(/^\s*\[[^\]]+\]\s*(.*)$/);
  return substoreText_(match ? match[1] : text);
}

function substoreNormalizeStorageArea_(value) {
  var text = substoreExtractTextAfterBracket_(value).toUpperCase().replace(/\s+/g, '');
  var match = text.match(/^([A-Z]+)-?0*(\d+)$/);
  return match ? match[1] + '-' + Number(match[2]) : text;
}

function substoreExtractBracketCode_(value) {
  var text = substoreText_(value);
  var match = text.match(/^\s*\[([^\]]+)\]/);
  return substoreText_(match ? match[1] : text);
}

function substoreHashPassword_(password) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(password));
  return bytes.map(function (byte) {
    var value = byte < 0 ? byte + 256 : byte;
    return ('0' + value.toString(16)).slice(-2);
  }).join('');
}

function substoreNow_() {
  return Utilities.formatDate(new Date(), SUBSTORE_TIME_ZONE_, 'yyyy-MM-dd HH:mm:ss');
}

function substoreGetVersion_() {
  var value = Number(PropertiesService.getScriptProperties().getProperty(SUBSTORE_VERSION_PROPERTY_) || '1');
  return isFinite(value) && value > 0 ? value : 1;
}

function substoreBumpVersion_() {
  var properties = PropertiesService.getScriptProperties();
  var next = substoreGetVersion_() + 1;
  properties.setProperty(SUBSTORE_VERSION_PROPERTY_, String(next));
  return next;
}

function substorePutCache_(cache, key, value, ttlSeconds) {
  try {
    var json = JSON.stringify(value);
    if (json.length <= 90000) cache.put(key, json, ttlSeconds);
  } catch (_) {}
}

function substoreJson_(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
