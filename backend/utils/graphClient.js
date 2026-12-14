/**
 * @fileoverview Microsoft Graph API client for SharePoint document and Excel table operations
 * 
 * Provides two main categories of functionality:
 * 
 * 1. **Billing Letter Generation** - Copies Word/Excel templates from SharePoint,
 *    fills in placeholder data using docxtemplater (Word) or Graph batch API (Excel),
 *    and returns the editable document URL.
 * 
 * 2. **Excel Table CRUD** - Reads, adds, updates, and deletes rows in SharePoint
 *    Excel workbook tables (EmployeeTable for manpower, PositionTable for billing rates).
 *    Uses workbook sessions for consistent updates with formula recalculation.
 * 
 * All functions are Express route handlers except graphRequest, graphBatchRequest, and mapToRow
 * which are internal helpers.
 */

import PizZip from 'pizzip'
import Docxtemplater from 'docxtemplater'
import axios from 'axios'
import { getGraphToken } from '#config/graphAuth.js'
import {
    DOF_TEMPLATES,
    DOF_SOURCE_SHEETS,
    DOF_SOA_SHEETS,
    DOF_TABLES,
    DOF_PLACEHOLDERS,
    DOF_BILLING_TABLES,
    DOF_BILLING_FORMULA_INDICES,
    DOF_FORMULA_INDICES,
    DOF_DAY_FORMULA_INDICES,
} from '#config/dof.config.js'
import {
    LIBI_TEMPLATES,
    LIBI_DRAFTS,
    LIBI_SHEET_ROLES,
    LIBI_INPUT_FIELDS,
    LIBI_TIME_FORMAT,
    LIBI_LETTER_TEMPLATE,
    LIBI_AMOUNT_COLUMNS,
} from '#config/libi.config.js'
import {
    LSI_TEMPLATES,
    LSI_DRAFTS,
    LSI_TIME_FORMAT,
    LSI_SHEET,
    LSI_FIELDS,
    LSI_LETTER_TEMPLATE,
    LSI_AMOUNT_COLUMN,
} from '#config/lsi.config.js'

/** Upper bound for any single throttle/backoff wait */
const THROTTLE_WAIT_CAP_MS = 60000

/**
 * True when Graph reports rate limiting: HTTP 429 or throttle error codes such
 * as FileOpenHostTooManyRequests / tooManyRequestsUncategorized. Workbook-host
 * throttling often returns these on non-429 statuses, with the finer-grained
 * code nested under error.innerError.code.
 */
const isThrottledResponse = (status, code, innerCode) =>
    status === 429 ||
    /toomanyrequests/i.test(code || '') ||
    /toomanyrequests/i.test(innerCode || '')

/**
 * Exponential backoff with jitter, capped at THROTTLE_WAIT_CAP_MS.
 * Starts at ~3s and roughly doubles each attempt so later retries ride out
 * workbook-host cooldown windows (FileOpenHost throttling can last a minute+).
 */
const backoffMs = attempt =>
    Math.min(3000 * Math.pow(2, attempt) + Math.random() * 1000, THROTTLE_WAIT_CAP_MS)

/** Prefers the Retry-After header when present; falls back to exponential backoff */
const throttleWaitMs = (retryAfterHeader, attempt) => {
    const retryAfterSec = parseInt(retryAfterHeader, 10)
    if (!isNaN(retryAfterSec) && retryAfterSec > 0) {
        return Math.min(retryAfterSec * 1000, THROTTLE_WAIT_CAP_MS)
    }
    return backoffMs(attempt)
}

/**
 * Excel day-fraction round-trips through a float, so an OT value written as
 * hours/24 can come back with a tiny representation drift. Comparing numbers
 * with === would mark every OT cell changed on every save, which defeats the
 * whole point of diffing.
 */
const DIFF_EPSILON = 1e-9

const isBlankValue = val => val === null || val === undefined || val === ''

/**
 * Coerces a cell to a comparable form. Blanks (null / undefined / '') collapse to
 * one class because the writers emit null for cleared cells while Graph may
 * return '' or omit trailing cells entirely; treating those as different would
 * rewrite every untouched row.
 *
 * A numeric-looking string is only folded into a number when the conversion is
 * lossless (`String(Number(s)) === s`). '007' therefore stays the string '007'
 * and does not match the number 7: employee numbers can carry leading zeros, and
 * a false "equal" silently skips a real write. Erring toward "different" costs
 * one extra write; erring toward "equal" loses data.
 */
const normalizeCell = val => {
    if (isBlankValue(val)) return null
    if (typeof val === 'number') return Number.isNaN(val) ? 'NaN' : val
    if (typeof val === 'boolean') return val
    if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed === '') return null
        const asNumber = Number(trimmed)
        return !Number.isNaN(asNumber) && String(asNumber) === trimmed ? asNumber : trimmed
    }
    // Objects (dates, rich values) are compared by identity-free JSON so a
    // re-read of the same cell still matches.
    return JSON.stringify(val)
}

/**
 * True when two row value arrays would write the same thing to the workbook.
 *
 * Compared over max(len) treating missing entries as blank, so trailing padding
 * added on the way out (config.minLength) does not register as a change.
 */
const valuesEqual = (a = [], b = []) => {
    const len = Math.max(Array.isArray(a) ? a.length : 0, Array.isArray(b) ? b.length : 0)
    for (let i = 0; i < len; i++) {
        const left = normalizeCell(a?.[i])
        const right = normalizeCell(b?.[i])

        if (typeof left === 'number' && typeof right === 'number') {
            // NaN was normalized to a string, so this only sees real numbers.
            if (Math.abs(left - right) > DIFF_EPSILON) return false
            continue
        }

        if (left !== right) return false
    }
    return true
}

/**
 * Reads every row of a workbook table, following pagination.
 * Shared by getDofTables (load) and saveDofTables (diff baseline).
 *
 * @returns {Promise<Array<{index: number, values: any[]}>>}
 */
const readTableRows = async (fileId, tableName, siteId) => {
    const rows = []
    let url = `/sites/${siteId}/drive/items/${fileId}/workbook/tables('${tableName}')/rows`
    while (url) {
        const page = await graphRequest('GET', url)
        rows.push(...(page.data.value ?? []))
        url = page.data['@odata.nextLink'] ?? null
    }
    return rows
}

/**
 * Sends an authenticated request to the Microsoft Graph API
 * Automatically acquires a bearer token, constructs the full Graph URL,
 * and merges custom headers/config into the axios request.
 * Retries throttled (429 / *TooManyRequests codes) and transient gateway
 * failures (502/503/504) with backoff, honoring the Retry-After header when
 * SharePoint provides one.
 * 
 * @param {string} method - HTTP method (GET, POST, PUT, PATCH, DELETE)
 * @param {string} url - Graph API path (e.g., '/sites/{id}/drive/...') or full HTTPS URL
 * @param {any} [data=null] - Request body data
 * @param {Object} [config={}] - Additional axios config (headers, responseType, validateStatus, etc.)
 *   May also include `maxRetries` (default 5) to control the retry budget.
 * @returns {Promise<import('axios').AxiosResponse>} Axios response from the Graph API
 * @throws {Error} If no Graph token is available, or after retries are exhausted
 */
export async function graphRequest(method, url, data = null, config = {}) {
    let graphPath = url
    
    if(!graphPath.startsWith('/')) {
        graphPath = '/' + graphPath
    }

    // Use full URL if already absolute, otherwise prepend Graph v1.0 base
    const finalUrl = url.startsWith('https://')
        ? url
        : `https://graph.microsoft.com/v1.0${graphPath}`

    const { maxRetries = 5, ...axiosConfig } = config

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const token = await getGraphToken()
        
        if(!token) {
            throw new Error('Microsoft Graph is missing')
        }

        try {
            return await axios({
                method,
                url: finalUrl,
                data,
                ...axiosConfig,
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                    ...(axiosConfig.headers || {})
                }
            })
        } catch (err) {
            const status = err?.response?.status
            const code = err?.response?.data?.error?.code
            const innerCode = err?.response?.data?.error?.innerError?.code
            const message = err?.response?.data?.error?.message

            const throttled = isThrottledResponse(status, code, innerCode)
            const transient = status === 502 || status === 503 || status === 504 ||
                /timeout|serviceunavailable|temporarilyunavailable/i.test(code || '')

            if ((!throttled && !transient) || attempt === maxRetries) throw err

            const waitMs = throttled
                ? throttleWaitMs(err?.response?.headers?.['retry-after'], attempt)
                : backoffMs(attempt)

            console.warn(
                `Graph request ${method} ${graphPath} throttled/failed (${status ?? err?.message}), ` +
                `retrying in ${Math.round(waitMs)}ms (attempt ${attempt + 1}/${maxRetries})`
            )
            await new Promise(r => setTimeout(r, waitMs))
        }
    }
}

/**
 * Sends a batch of requests to the Microsoft Graph API in a single HTTP call
 * Uses the $batch endpoint for atomic multi-operation execution within a workbook session.
 * Retries throttled requests (HTTP 429 or *TooManyRequests codes, including
 * FileOpenHostTooManyRequests and the nested tooManyRequestsUncategorized) and
 * transient gateway/timeout failures (502/503/504, e.g.
 * FileOpenBaseDocumentCheckHostTimeout) with backoff, recreating the
 * workbook session via `refreshSession` when it expires or the host wedges mid-save.
 * Throws if any individual request in the batch returns a 4xx/5xx status after retries.
 * 
 * @param {Array<{ id: string, method: string, url: string, headers?: Object, body?: any }>} requests - Array of batch request objects
 * @param {string} sessionId - Active workbook session ID for consistent operations
 * @param {Object} [options] - { maxRetries: number, refreshSession: () => Promise<string> }
 *   `refreshSession` closes the expired session, creates a new one, and returns its ID
 * @returns {Promise<Object>} Batch response data containing individual response results
 * @throws {Error} If any batch operation fails with status >= 400
 */
export async function graphBatchRequest(requests, sessionId, options = {}) {
    const { maxRetries = 5, refreshSession } = options

    let pending = requests

    const isInvalidSession = obj =>
        /invalidsession/i.test(obj?.error?.code || '')

    // Transient workbook-host failures (gateway timeouts, host can't open the
    // file) typically succeed on retry with a fresh session.
    //
    // The 500 case deliberately does NOT require a matching message any more. A
    // real 3,884-row save aborted on `{ id: 'oTimekeep-28', status: 500, error:
    // 'UnknownError' }` with no matching body text, so this test failed and the
    // whole save was thrown away. A bare UnknownError from the workbook host is
    // host-side noise rather than bad data, so it is retried like any other
    // transient failure. Genuine data errors (bad row index, malformed table
    // reference) come back as 400s and still fail fast below.
    const isTransientFailure = (status, code, message) =>
        status === 502 || status === 503 || status === 504 ||
        /timeout|serviceunavailable|temporarilyunavailable/i.test(code || '') ||
        (status === 500 &&
            (/unknownerror/i.test(code || '') ||
                /unknownerror/i.test(message || '') ||
                /service is unavailable|WACError|technical difficulties/i.test(message || '')))

    const waitForThrottle = async (retryAfterValues, attempt) => {
        const retryAfter = retryAfterValues
            .map(v => parseInt(v, 10))
            .filter(n => !isNaN(n) && n > 0)

        let waitMs = retryAfter.length > 0
            ? Math.max(...retryAfter) * 1000
            : backoffMs(attempt)

        waitMs = Math.min(waitMs, THROTTLE_WAIT_CAP_MS)

        console.warn(`Graph batch throttled, retrying in ${Math.round(waitMs)}ms`)

        if (waitMs > 15000 && refreshSession) {
            try {
                const newSessionId = await refreshSession()
                if (newSessionId) sessionId = newSessionId
            } catch (err) {
                console.warn('Session refresh failed during throttle wait:', err?.message)
            }
        }

        await new Promise(r => setTimeout(r, waitMs))
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const token = await getGraphToken()

        const res = await axios.post(
            'https://graph.microsoft.com/v1.0/$batch',
            { requests: pending },
            {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'workbook-session-id': sessionId
                },
                validateStatus: () => true
            }
        )

        // Whole batch rejected, e.g. invalid workbook session or throttled endpoint
        if (res.status >= 400) {
            if (isInvalidSession(res.data) && refreshSession && attempt < maxRetries) {
                console.warn('Workbook session invalid, recreating session and retrying batch')
                const newSessionId = await refreshSession()
                if (newSessionId) sessionId = newSessionId
                continue
            }

            if (isThrottledResponse(res.status, res.data?.error?.code, res.data?.error?.innerError?.code) && attempt < maxRetries) {
                await waitForThrottle([res.headers?.['retry-after']], attempt)
                continue
            }

            if (isTransientFailure(res.status, res.data?.error?.code, res.data?.error?.message) && attempt < maxRetries) {
                console.warn(`Batch request hit transient error ${res.status}, refreshing session and retrying`)
                if (refreshSession) {
                    try {
                        const newSessionId = await refreshSession()
                        if (newSessionId) sessionId = newSessionId
                    } catch (err) {
                        console.warn('Session refresh failed during transient retry:', err?.message)
                    }
                }
                await new Promise(r => setTimeout(r, backoffMs(attempt)))
                continue
            }

            console.error('Batch request failed: ', res.data?.error || res.data)
            throw new Error('Some batch operations failed')
        }

        const failed = res.data.responses.filter(r => r.status >= 400)

        if (failed.length === 0) {
            return res.data
        }

        const invalidSessionFailures = failed.filter(r => isInvalidSession(r.body))

        if (invalidSessionFailures.length > 0 && refreshSession && attempt < maxRetries) {
            console.warn('Batch operations report invalid session, recreating session and retrying')
            const newSessionId = await refreshSession()
            if (newSessionId) sessionId = newSessionId
            continue
        }

        const throttled = failed.filter(r =>
            isThrottledResponse(r.status, r.body?.error?.code, r.body?.error?.innerError?.code)
        )

        if (throttled.length > 0 && attempt < maxRetries) {
            const retryAfterValues = throttled.flatMap(r => {
                const headers = r.headers || {}
                const value = headers['Retry-After'] ?? headers['retry-after']
                return value ? [value] : []
            })

            await waitForThrottle(retryAfterValues, attempt)

            const failedIds = new Set(failed.map(f => f.id))
            pending = requests.filter(r => failedIds.has(r.id))
            continue
        }

        // Workbook-host timeouts (e.g. FileOpenBaseDocumentCheckHostTimeout) —
        // retry only when every failure is transient so hard errors still throw.
        const transient = failed.filter(r =>
            isTransientFailure(r.status, r.body?.error?.code || r.body?.error?.innerError?.code, r.body?.error?.message)
        )

        if (transient.length > 0 && transient.length === failed.length && attempt < maxRetries) {
            console.warn(`${transient.length} batch operation(s) hit transient workbook errors, refreshing session and retrying`)

            if (refreshSession) {
                try {
                    const newSessionId = await refreshSession()
                    if (newSessionId) sessionId = newSessionId
                } catch (err) {
                    console.warn('Session refresh failed during transient retry:', err?.message)
                }
            }

            await new Promise(r => setTimeout(r, backoffMs(attempt)))

            const failedIds = new Set(transient.map(f => f.id))
            pending = requests.filter(r => failedIds.has(r.id))
            continue
        }

        for (const failure of failed) {
            console.error('Batch failures: ', failure.body.error)
        }

        const error = new Error('Some batch operations failed')
        // Carry the failing request ids so callers can report what did not save
        // instead of only surfacing a generic failure.
        error.failedRequests = failed.map(f => ({ id: f.id, status: f.status, error: f.body?.error?.code }))
        throw error
    }
}

/**
 * Lists available document templates for a client from SharePoint
 * Fetches children of the Templates/{code} folder and classifies each as 'excel' or 'word'
 * 
 * @param {import('express').Request} req - Request with params: { code } (client code)
 * @param {import('express').Response} res - Response with array of { id, name, type }
 */
export async function listTemplates(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { code } = req.params

        const response = await graphRequest(
            "GET",
            `/sites/${SITE_ID}/drive/root:/Templates/${code}:/children`
        )

        const templates = response.data.value.map(file => ({
            id: file.id,
            name: file.name,
            type: (file.name.endsWith('.xlsx') || file.name.endsWith('.xlsm')) ? 'excel' : 'word'
        }))

        res.json(templates)
    } catch (err) {
        console.log(err)
        res.status(500).json({ message: 'Failed to load templates', err })
    }
}

/**
 * Creates a Word billing letter from a SharePoint DOCX template
 * 
 * Workflow:
 * 1. Resolves the destination folder (BillingLetterDrafts/{code})
 * 2. Copies the template to the destination with a timestamped filename
 * 3. If isBlank=true, returns the document URL immediately
 * 4. Otherwise, downloads the copy, fills placeholders using docxtemplater,
 *    re-uploads the modified document, and returns the edit URL
 * 
 * @param {import('express').Request} req - Request with params: { code }, body: { templateId, data, isBlank }
 * @param {import('express').Response} res - Response with { documentId, editUrl }
 */
export async function createWordBillingLetter(req, res) {
  try {
    const { code } = req.params
    const { templateId, data, isBlank } = req.body;
    const SITE_ID = process.env.SHAREPOINT_SITE_ID;

    const currentDate = new Date()
    const fileName = `Billing-Letter-${code.toUpperCase()}` + 
                     `-${currentDate.getMonth() + 1}-${currentDate.getDate()}-${currentDate.getFullYear()}` + 
                     ` ${currentDate.getHours()}${currentDate.getMinutes()}${currentDate.getSeconds()}.docx`;

    // 1. Resolve destination folder
    const folder = await graphRequest(
      'GET',
      `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
    );

    // 2. Start async copy of template to destination
    await graphRequest(
      'POST',
      `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
      {
        name: fileName,
        parentReference: { id: folder.data.id }
      },
      { validateStatus: s => s === 202 }
    );

    // Wait for SharePoint copy to complete
    await new Promise(r => setTimeout(r, 5000));

    // 3. Find the copied file in the destination folder
    const children = await graphRequest(
      'GET',
      `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
    );

    const doc = children.data.value.find(f => f.name === fileName);

    if (!doc) throw new Error('Copied document not found');

    // 4. If blank template requested, return immediately without data filling
    if(isBlank) {
        return res.json({
            documentId: doc.id,
            editUrl: doc.webUrl
        });
    }

    // 5. Download the copied file content
    const fileRes = await graphRequest(
      'GET',
      `/sites/${SITE_ID}/drive/items/${doc.id}/content`,
      null,
      { responseType: 'arraybuffer' }
    )

    // 6. Replace template placeholders using docxtemplater
    const zip = new PizZip(fileRes.data)

    const docx = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true
    })

    docx.render(data)

    const buffer = docx.getZip().generate({
        type: 'nodebuffer'
    })

    // 7. Upload the modified document back to SharePoint
    await graphRequest(
        'PUT',
        `/sites/${SITE_ID}/drive/items/${doc.id}/content`,
        buffer,
        {
            headers: {
                'Content-Type': 
                    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            }
        }
    )

    // 8. Return document ID and edit URL for the client to open
    res.json({
        documentId: doc.id,
        editUrl: doc.webUrl
    })

  } catch (err) {
    console.error(err?.response?.data || err);
    res.status(500).json({ message: 'Failed to create document' });
  }
}

/**
 * Creates an Excel (SPAD) billing letter from a SharePoint XLSX template
 * 
 * Workflow:
 * 1. Copies the Excel template to BillingLetterDrafts/{code}
 * 2. If isBlank=true, returns the document URL immediately
 * 3. Otherwise, opens a workbook session and uses the Graph batch API to:
 *    - Fill the BILLING LETTER sheet with formatted billing data (dates, amounts, names)
 *    - Fill the TRANSMITTAL sheet with billing assistant info
 *    - Add transmittal item rows to the TransmittalTable if provided
 * 4. Forces full formula recalculation and closes the workbook session
 * 
 * @param {import('express').Request} req - Request with params: { code }, body: { templateId, data, isBlank }
 *   data includes: billingDate, monthAndYear, clientName, amount, pmcNo, bAsstName, bcuChiefName, transmittalItems[]
 * @param {import('express').Response} res - Response with { documentId, editUrl }
 */
export async function createSpadBillingLetter(req, res) {
    try {
        const { code } = req.params
        const { templateId, data, isBlank } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const fileName =
            `Billing-Letter-${code.toUpperCase()}-` +
            `${now.getMonth() + 1}-${now.getDate()}-${now.getFullYear()}-` +
            `${now.getHours()}${now.getMinutes()}${now.getSeconds()}.xlsx`

        // 1. Resolve destination folder
        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        // 2. Copy template to destination
        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
            {
                name: fileName,
                parentReference: { id: folder.data.id }
            },
            { validateStatus: s => s === 202 }
        )

        // Wait for SharePoint copy to complete
        await new Promise(r => setTimeout(r, 2000))

        // 3. Find the copied Excel file
        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const excelFile = children.data.value.find(f => f.name === fileName)

        if (!excelFile) throw new Error('Copied Excel file not found')

        // If blank template requested, return immediately
        if (isBlank) {
            return res.json({
                documentId: excelFile.id,
                editUrl: excelFile.webUrl
            })
        }

        const fileId = excelFile.id

        // Open a workbook session for atomic multi-cell updates
        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        // ==========================================
        // BILLING LETTER SHEET - Fill billing data cells
        // ==========================================
        const billingSheet = 'BILLING LETTER'

        // Helper to parse date and extract UTC components (avoids timezone issues)
        const getDateParts = (dateStr) => {
            const date = new Date(dateStr)
            return {
                year: date.getUTCFullYear(),
                month: date.getUTCMonth() + 2,
                day: date.getUTCDate() + 1
            }
        }

        const billingDate = getDateParts(data.billingDate)
        const monthAndYear = getDateParts(data.monthAndYear)

        // Cell-value pairs for the BILLING LETTER sheet using Excel DATE function for accurate dates
        const billingUpdates = [
            ['I4', `=CONCAT("SOA NO: PMS ", TEXT(DATE(${monthAndYear.year}, ${monthAndYear.month}, 1), "yyyy"))`],
            ['I5', `=UPPER(TEXT(DATE(${monthAndYear.year}, ${monthAndYear.month}, 1), "mmmm"))`],
            ['I6', `=UPPER(TEXT(DATE(${monthAndYear.year}, ${monthAndYear.month}, ${billingDate.day}), "mmmm dd, yyyy"))`],
            ['A20', `=CONCAT("Property security and upkeep services rendered by LBRDC as of ", TEXT(DATE(${monthAndYear.year}, ${monthAndYear.month}, 1), "mmmm yyyy"))`],
            ['A21', `for ${data.clientName}`],
            ['B25', `=UPPER(TEXT(DATE(${monthAndYear.year}, ${monthAndYear.month}, 1), "mmmm yyyy"))`],
            ['K25', data.amount],
            ['K29', '=SUM(K22:K28)'],
            ['I35', `PMC NO. ${data.pmcNo}`],
            ['B37', `=UPPER(TEXT(DATE(${monthAndYear.year}, ${monthAndYear.month}, 1), "mmmm yyyy"))`],
            ['A44', data.bAsstName],
            ['E44', data.bcuChiefName]
        ]

        // Convert cell updates to Graph batch request format
        const batchRequests = billingUpdates.map(([cell, value], index) => ({
            id: `billing-${index + 1}`,
            method: 'PATCH',
            url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${billingSheet}')/range(address='${cell}')`,
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[value]] }
        }))

        await graphBatchRequest(batchRequests, sessionId)

        // ==========================================
        // TRANSMITTAL SHEET - Fill transmittal header cells
        // ==========================================
        const transmittalSheet = 'TRANSMITTAL'

        const transmittalBatch = [
            ['B11', `=UPPER(TEXT(DATE(${billingDate.year}, ${billingDate.month-1}, ${billingDate.day}), "mmmm dd, yyyy"))`],
            ['E11', data.bAsstName],
            ['B30', data.bAsstName]
        ].map(([cell, value], index) => ({
            id: `${index + 1}`,
            method: 'PATCH',
            url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${transmittalSheet}')/range(address='${cell}')`,
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[value]] }
        }))

        await graphBatchRequest(transmittalBatch, sessionId)

        // Add transmittal item rows to the TransmittalTable if provided
        if (Array.isArray(data.transmittalItems) && data.transmittalItems.length > 0) {
            const rows = data.transmittalItems.map(item => {
                const itemDate = new Date(item.monthYear)
                return [
                    '=ROW()-ROW(TransmittalTable[#Headers])',  // Auto-incrementing row number
                    item.property,
                    `=UPPER(TEXT("${itemDate.getMonth() + 1}/${itemDate.getFullYear()}", "mmmm yyyy"))`,
                    item.amount,
                    item.pmcNo,
                    '="x"'  // Checkbox formula
                ]
            })

            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('TransmittalTable')/rows/add`,
                { values: rows }
            )
        }

        // Force full recalculation of all formulas in the workbook
        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        // Close workbook session to persist all changes
        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({
            documentId: excelFile.id,
            editUrl: excelFile.webUrl
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create Excel document' })
    }
}

export async function createOfbankBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, dateRange } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${code.toUpperCase()}-Billing-${dateRange.label}-${timestamp}.xlsm`

        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
            {
                name: fileName,
                parentReference: { id: folder.data.id }
            },
            { validateStatus: s => s === 202 }
        )

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const excelFile = children.data.value.find(f => f.name === fileName)

        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({
            documentId: excelFile.id,
            editUrl: excelFile.webUrl,
            fileName
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create OFBANK billing' })
    }
}

export async function setupOfbankBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { dateRange, soaNo } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const janSheetName = `Janitorial ${dateRange.sheetLabel}`
        const manSheetName = `Manpower ${dateRange.sheetLabel}`

        const renameBatch = [
            {
                id: 'rename-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{jBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: janSheetName }
            },
            {
                id: 'rename-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{oBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: manSheetName }
            }
        ]

        await graphBatchRequest(renameBatch, sessionId)

        const dateBatch = [
            {
                id: 'date-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${janSheetName}')/range(address='A4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['for the period ' + dateRange.label]] }
            },
            {
                id: 'date-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${manSheetName}')/range(address='A4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['for the period ' + dateRange.label]] }
            },
            {
                id: 'date-3',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('OFBANK MANPOWER')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['FOR THE PERIOD OF ' + dateRange.label]] }
            },
            {
                id: 'date-4',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('OFBANK MANPOWER')/range(address='G6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo}`]] }
            }
        ]

        await graphBatchRequest(dateBatch, sessionId)

        await replacePlaceholdersInWorksheets(fileId, sessionId, SITE_ID, {
            acctAsst: acctAsst.toUpperCase(),
            bcuChief: bcuChief.toUpperCase()
        })

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'Billing setup complete' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup OFBANK billing' })
    }
}

export async function getOfbankTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params

        const [jRes, oRes] = await Promise.all([
            graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('jBillingTable')/rows`
            ),
            graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('oBillingTable')/rows`
            )
        ])

        res.json({
            jBilling: jRes.data.value.map(r => ({ index: r.index, values: r.values[0] })),
            oBilling: oRes.data.value.map(r => ({ index: r.index, values: r.values[0] }))
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to read billing tables' })
    }
}

export async function saveOfbankTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { jBillingRows, oBillingRows } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const JBILLING_FORMULA_INDICES = [0, 2, 3, 4, 5, 6]
        const OBILLING_FORMULA_INDICES = [0, 2, 3, 4]

        function buildBatchRequests(rows, tableName, formulaIndices) {
            return rows.map(row => {
                const values = row.values.map((val, i) =>
                    formulaIndices.includes(i) ? null : val
                )
                return {
                    id: `${tableName}-${row.index}`,
                    method: 'PATCH',
                    url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/itemAt(index=${row.index})`,
                    headers: { 'Content-Type': 'application/json' },
                    body: { values: [values] }
                }
            })
        }

        const jBatch = buildBatchRequests(jBillingRows, 'jBillingTable', JBILLING_FORMULA_INDICES)
        const oBatch = buildBatchRequests(oBillingRows, 'oBillingTable', OBILLING_FORMULA_INDICES)

        const allRequests = [...jBatch, ...oBatch]

        for (let i = 0; i < allRequests.length; i += 20) {
            const chunk = allRequests.slice(i, i + 20)
            await graphBatchRequest(chunk, sessionId)
        }

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'Billing data saved successfully' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to save billing data' })
    }
}

// ==========================================
// UNACOM MANPOWER BILLING FUNCTIONS
// ==========================================

export async function createUnacomBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, dateRange } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${code.toUpperCase()}-Billing-${dateRange.label}-${timestamp}.xlsm`

        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
            {
                name: fileName,
                parentReference: { id: folder.data.id }
            },
            { validateStatus: s => s === 202 }
        )

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const excelFile = children.data.value.find(f => f.name === fileName)

        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({
            documentId: excelFile.id,
            editUrl: excelFile.webUrl,
            fileName
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create UNACOM billing' })
    }
}

export async function setupUnacomBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { dateRange, soaNo, month, year, period, billingPeriodStart, billingPeriodEnd } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
        const monthIndex = months.indexOf(month)
        const endMonth = (period === 'second' && monthIndex >= 0 && monthIndex < 11)
            ? months[monthIndex + 1]
            : (period === 'second' && monthIndex === 11 ? months[0] : month)
        const monthUpper = String(month).toUpperCase()
        const endMonthUpper = String(endMonth).toUpperCase()

        const start = billingPeriodStart
        const end = billingPeriodEnd
        const billingPeriod = `${start}-${end}`

        const janSheetName = `Janitorial ${dateRange.sheetLabel}`
        const manSheetName = `Manpower ${month} ${start}-${endMonth} ${end}, ${year}`

        // rename janitorial sheet
        try {
            await graphBatchRequest([{
                id: 'rename-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{jBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: janSheetName }
            }], sessionId)
        } catch (e) { /* ignore */ }

        // rename manpower sheet
        try {
            await graphBatchRequest([{
                id: 'rename-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{mBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: manSheetName }
            }], sessionId)
        } catch (e) { /* ignore */ }

        const dateBatch = [
            {
                id: 'date-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${janSheetName}')/range(address='A4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['for the period ' + dateRange.label]] }
            },
            {
                id: 'date-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${manSheetName}')/range(address='A4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['for the period ' + month + ' ' + billingPeriod + ', ' + year]] }
            }
        ]
        await graphBatchRequest(dateBatch, sessionId)

        // UNACOM MANPOWER sheet B4
        let b4Value
        if (period === 'first') {
            b4Value = `FOR THE PERIOD OF ${monthUpper} ${billingPeriod}, ${year}`
        } else {
            b4Value = `FOR THE PERIOD OF ${monthUpper} ${start}, ${year} TO ${endMonthUpper} ${end}, ${year}`
        }

        const summaryBatch = [
            {
                id: 'sum-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('UNACOM MANPOWER')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[b4Value]] }
            },
            {
                id: 'sum-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('UNACOM MANPOWER')/range(address='K7')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo}`]] }
            }
        ]
        await graphBatchRequest(summaryBatch, sessionId)

        await replacePlaceholdersInWorksheets(fileId, sessionId, SITE_ID, {
            acctAsst: (req.body.acctAsst || '').toUpperCase(),
            bcuChief: (req.body.bcuChief || '').toUpperCase()
        })

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'Billing setup complete' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup UNACOM billing' })
    }
}

export async function getUnacomTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params

        const [jRes, oRes] = await Promise.all([
            graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('jBillingTable')/rows`
            ),
            graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('oBillingTable')/rows`
            )
        ])

        res.json({
            jBilling: jRes.data.value.map(r => ({ index: r.index, values: r.values[0] })),
            oBilling: oRes.data.value.map(r => ({ index: r.index, values: r.values[0] }))
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to read billing tables' })
    }
}

export async function saveUnacomTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { jBillingRows, oBillingRows } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const JBILLING_FORMULA_INDICES = [0, 2, 3, 4, 5, 6]
        const OBILLING_FORMULA_INDICES = [0, 2, 3, 4]

        function buildBatchRequests(rows, tableName, formulaIndices) {
            return rows.map(row => {
                const values = row.values.map((val, i) =>
                    formulaIndices.includes(i) ? null : val
                )
                return {
                    id: `${tableName}-${row.index}`,
                    method: 'PATCH',
                    url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/itemAt(index=${row.index})`,
                    headers: { 'Content-Type': 'application/json' },
                    body: { values: [values] }
                }
            })
        }

        const jBatch = buildBatchRequests(jBillingRows, 'jBillingTable', JBILLING_FORMULA_INDICES)
        const oBatch = buildBatchRequests(oBillingRows, 'oBillingTable', OBILLING_FORMULA_INDICES)

        const allRequests = [...jBatch, ...oBatch]

        for (let i = 0; i < allRequests.length; i += 20) {
            const chunk = allRequests.slice(i, i + 20)
            await graphBatchRequest(chunk, sessionId)
        }

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'Billing data saved successfully' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to save billing data' })
    }
}

// ==========================================
// EXCEL TABLE CRUD FUNCTIONS (Manpower/Rates)
// ==========================================

/**
 * Lists all rows from a SharePoint Excel workbook table
 * Fetches every row with its index and cell values
 * 
 * @param {import('express').Request} req - Request with params: { code }, query: { fileName, tableName }
 * @param {import('express').Response} res - Response with { list: [{ index, values }] }
 */
export async function listData(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { code } = req.params
        const { fileName, tableName } = req.query

        const response = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/rows`
        )

        const rows = response.data.value
        
        res.json({
            list: rows.map(r => ({ index: r.index, values: r.values[0] }))
        })
    } catch (error) {
        console.log(error?.response?.data)
        res.status(500).json({ message: "Failed to list data" })
    }
}

/**
 * Gets a single row from a SharePoint Excel table by its row index
 * 
 * @param {import('express').Request} req - Request with params: { code, index }, query: { fileName, tableName }
 * @param {import('express').Response} res - Response with { index, data: values[] }
 */
export async function getFromTable(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { code, index } = req.params
        const { fileName, tableName } = req.query

        const response = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/rows/itemAt(index=${index})?$select=index,values`
        )

        const data = response.data

        res.json({ 
            index: data.index,
            data: data.values[0]
         })
    } catch (error) {
        console.log(error)
        res.status(500).json({ message: "Failed to get manpower" })
    }
}

/**
 * Fetches the column headers of a SharePoint Excel table and detects formula columns
 *
 * @param {import('express').Request} req - Request with params: { code }, query: { fileName, tableName }
 * @param {import('express').Response} res - Response with { columns: string[], formulaColumns: string[] }
 */
export async function getTableColumns(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { code } = req.params
        const { fileName, tableName } = req.query

        const colRes = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/columns`
        )

        const columns = (colRes.data.value ?? []).map(c => c.name)

        // Detect formula columns from formulas present anywhere in the table.
        let formulaColumns = []
        let rangeFormulaError
        const collectFormulaColumns = (formulas) => {
            const formulaRows = Array.isArray(formulas?.[0]) ? formulas : [formulas ?? []]
            formulaRows.forEach(row => {
                columns.forEach((name, idx) => {
                    const formula = row?.[idx]
                    if (typeof formula === 'string' && formula.trim().startsWith('=') && !formulaColumns.includes(name)) {
                        formulaColumns.push(name)
                    }
                })
            })
        }

        try {
            const rangeRes = await graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/dataBodyRange?$select=formulas`
            )
            collectFormulaColumns(rangeRes.data?.formulas)
        } catch (error) {
            rangeFormulaError = error
        }

        // Fall back to the rows endpoint if the range formulas could not be read,
        // or contained no formulas.
        if (formulaColumns.length === 0) {
            let rowsFormulaError
            if (columns.length > 0) {
                try {
                    const rowsRes = await graphRequest(
                        'GET',
                        `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/rows?$select=formulas`
                    )
                    rowsRes.data?.value?.forEach(row => {
                        collectFormulaColumns(row?.formulas)
                    })
                } catch (error) {
                    rowsFormulaError = error
                }
            }
            if (rangeFormulaError && rowsFormulaError) {
                throw new Error(`Unable to inspect table formulas: ${rowsFormulaError.message}`)
            }
        }

        res.json({ columns, formulaColumns })
    } catch (error) {
        console.log(error?.response?.data || error)
        res.status(500).json({ message: 'Failed to get table columns' })
    }
}

/**
 * Adds a new row to a SharePoint Excel table
 * Maps the form data to a row array using the columnMap, respecting formula columns
 * that should remain null (calculated by Excel formulas, not written by the API)
 * 
 * @param {import('express').Request} req - Request with params: { code }, query: { fileName, tableName }, body: { form, columnMap }
 * @param {import('express').Response} res - Response with { message, data: values[] }
 */
export async function addToTable(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { code } = req.params
        const { fileName, tableName } = req.query
        const { form, columnMap } = req.body

        let singleData = mapToRow(columnMap, form, tableName)

        const addedData = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/rows/add`,
            { values: [singleData] }
        )

        const finalData = addedData.data

        res.json({
            message: tableName === 'EmployeeTable' ? 'Added Employee' : 'Added Billing Rate',
            data: finalData.values[0]
        })
    } catch (error) {
        console.log(error.response.data)
        res.status(500).json({ message: "Failed to add to table" })
    }
}

/**
 * Updates an existing row in a SharePoint Excel table by index
 * Uses a workbook session to ensure atomic updates with formula recalculation.
 * 
 * Session lifecycle: create session → patch row → recalculate formulas → close session
 * 
 * @param {import('express').Request} req - Request with params: { code, index }, query: { fileName, tableName }, body: { form, columnMap }
 * @param {import('express').Response} res - Response with { message, data: updatedRow }
 */
export async function updateRow(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { code, index } = req.params
        const { fileName, tableName } = req.query
        const { form, columnMap } = req.body

        const updatedRow = mapToRow(columnMap, form, tableName)

        // Create workbook session for consistent updates
        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        // Patch the specific row with updated values
        await graphRequest(
            'PATCH',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/rows/itemAt(index=${index})`,
            { values: [updatedRow] },
            { headers: { 'workbook-session-id': sessionId } }
        )

        // Force recalculation of all formulas affected by the update
        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/application/calculate`,
            { calculationType: 'Full' },
            { headers: { 'workbook-session-id': sessionId } }
        )

        // Close workbook session to persist changes
        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({
            message: 'Row updated successfully!',
            data: updatedRow
        })
    } catch (error) {
        console.log(error.response?.data || error)
        res.status(500).json({ message: 'Update manpower failed' })
    }
}

/**
 * Deletes a row from a SharePoint Excel table by index
 * Uses a workbook session to ensure atomic deletion with formula recalculation.
 * 
 * Session lifecycle: create session → delete row → recalculate formulas → close session
 * 
 * @param {import('express').Request} req - Request with params: { code, index }, query: { fileName, tableName }
 * @param {import('express').Response} res - Response with { message, success }
 */
export async function deleteFromTable(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { code, index } = req.params
        const { fileName, tableName } = req.query

        // Create workbook session for consistent delete
        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        // Delete the row at the specified index
        await graphRequest(
            'DELETE',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/tables/${tableName}/rows/itemAt(index=${index})`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        // Force recalculation of formulas affected by row deletion
        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/application/calculate`,
            { calculationType: 'Full' },
            { headers: { 'workbook-session-id': sessionId } }
        )

        // Close workbook session to persist changes
        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/root:/Templates/${code}/${fileName}:/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({
            message: tableName === 'EmployeeTable' ? 'Deleted Employee' : 'Deleted Billing Rate',
            success: true
        })
    } catch (error) {
        console.log(error.response?.data || error)
        res.status(500).json({ message: 'Delete from table failed' })
    }
}

/**
 * Employee table columns that are computed by Excel formulas
 * These columns receive null values during row writes to preserve formula calculations
 * @type {string[]}
 */
const MANPOWER_FORMULA_COLUMNS = [
    'posName',
    'dept',
    'semiMonthlyRate',
    'endorsed',
    'difference'
]

/**
 * Rates/Position table columns that are computed by Excel formulas
 * @type {string[]}
 */
const RATES_FORMULA_COLUMNS = ['semiMonthlyRate']

/**
 * Maps form data to an ordered row array for Excel table insertion
 * 
 * For each column in the columnMap:
 * - If the column is a formula column for the given table type, returns null
 *   (preserves Excel formula calculations in those cells)
 * - Otherwise, returns the value from the form data if the key exists, or null
 * 
 * @param {string[]} columnMap - Ordered array of column names defining the row structure
 * @param {Object} data - Form data object with named keys matching column names
 * @param {string} tableName - Table name ('EmployeeTable' or 'PositionTable') to determine formula columns
 * @returns {Array<any>} Ordered array of cell values for the table row
 */
function mapToRow(columnMap, data, tableName) {
    return columnMap.map(col => {
        // Return null for formula columns to preserve Excel calculations
        if(tableName === 'EmployeeTable' && MANPOWER_FORMULA_COLUMNS.includes(col)) {
            return null
        }        
        else if(tableName === 'PositionTable' && RATES_FORMULA_COLUMNS.includes(col)) {
            return null
        }
        return col in data ? data[col] : null
    })
}

export async function createMonthlySuppliesBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, month, year } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${code.toUpperCase()}-Monthly-Supplies-${month} ${year}-${timestamp}.xlsx`

        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
            {
                name: fileName,
                parentReference: { id: folder.data.id }
            },
            { validateStatus: s => s === 202 }
        )

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const excelFile = children.data.value.find(f => f.name === fileName)

        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({
            documentId: excelFile.id,
            editUrl: excelFile.webUrl,
            fileName
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create monthly supplies billing' })
    }
}

export async function setupMonthlySuppliesBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { month, year, period1, billingAmount1, period2, billingAmount2, annualRentalFee } = req.body

        const rental = ((annualRentalFee * 0.22) + annualRentalFee) / 12  // Monthly rental fee with 12% VAT and 10% Administrative fee

        const now = new Date()
        const months = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
                        'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER']
        const dateCreated = `${months[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`
        const monthPeriod = `FOR THE PERIOD OF ${month} ${year}`

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        // Rename the first worksheet to the month name
        const worksheetsRes = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        const firstSheet = worksheetsRes.data.value[0]
        const sheet = month

        await graphRequest(
            'PATCH',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/${firstSheet.id}`,
            { name: sheet },
            { headers: { 'workbook-session-id': sessionId } }
        )

        const cellUpdates = [
            ['C10', monthPeriod],
            ['C12', dateCreated],
            ['C20', period1],
            ['E20', billingAmount1],
            ['C21', period2],
            ['E21', billingAmount2],
            ['E23', rental]
        ]

        const batchRequests = cellUpdates.map(([cell, value], index) => ({
            id: `supplies-${index + 1}`,
            method: 'PATCH',
            url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheet}')/range(address='${cell}')`,
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[value]] }
        }))

        await graphBatchRequest(batchRequests, sessionId)

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'Monthly supplies billing setup complete' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup monthly supplies billing' })
    }
}

// ==========================================
// BTR MISS BILLING FUNCTIONS
// ==========================================

export async function createBtrMissBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, dateRange } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${code.toUpperCase()}-MISS-Billing-${dateRange.label}-${timestamp}.xlsm`

        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
            {
                name: fileName,
                parentReference: { id: folder.data.id }
            },
            { validateStatus: s => s === 202 }
        )

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const excelFile = children.data.value.find(f => f.name === fileName)

        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({
            documentId: excelFile.id,
            editUrl: excelFile.webUrl,
            fileName
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create BTr MISS billing' })
    }
}

export async function setupBtrMissBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { dateRange, soaNo_MISS, billingPeriod, acctAsst, bcuChief } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const itSheetName = `IT Billing ${dateRange.sheetLabel}`

        const renameBatch = [
            {
                id: 'rename-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{itBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: itSheetName }
            }
        ]

        await graphBatchRequest(renameBatch, sessionId)

        const dateBatch = [
            {
                id: 'date-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${itSheetName}')/range(address='A4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['for the period ' + dateRange.label]] }
            },
            {
                id: 'date-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('MISS')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['FOR THE PERIOD OF ' + billingPeriod]] }
            },
            {
                id: 'date-3',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('MISS')/range(address='H6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_MISS}`]] }
            }
        ]

        await graphBatchRequest(dateBatch, sessionId)

        await replacePlaceholdersInWorksheets(fileId, sessionId, SITE_ID, {
            acctAsst: acctAsst.toUpperCase(),
            bcuChief: bcuChief.toUpperCase()
        })

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'BTr MISS billing setup complete' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup BTr MISS billing' })
    }
}

export async function getBtrMissTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params

        const itRes = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('itBillingTable')/rows`
        )

        res.json({
            itBilling: itRes.data.value.map(r => ({ index: r.index, values: r.values[0] }))
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to read BTr MISS billing tables' })
    }
}

export async function saveBtrMissTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { itBillingRows } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const ITBILLING_FORMULA_INDICES = [0, 2, 3, 4, 5, 6]

        function buildBatchRequests(rows, tableName, formulaIndices) {
            return rows.map(row => {
                const values = row.values.map((val, i) =>
                    formulaIndices.includes(i) ? null : val
                )
                return {
                    id: `${tableName}-${row.index}`,
                    method: 'PATCH',
                    url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/itemAt(index=${row.index})`,
                    headers: { 'Content-Type': 'application/json' },
                    body: { values: [values] }
                }
            })
        }

        const itBatch = buildBatchRequests(itBillingRows, 'itBillingTable', ITBILLING_FORMULA_INDICES)

        for (let i = 0; i < itBatch.length; i += 20) {
            const chunk = itBatch.slice(i, i + 20)
            await graphBatchRequest(chunk, sessionId)
        }

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'BTr MISS billing data saved successfully' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to save BTr MISS billing data' })
    }
}

// ==========================================
// BTR JANITORIAL BILLING FUNCTIONS
// ==========================================

export async function createBtrJanitorialBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, dateRange } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${code.toUpperCase()}-Janitorial-Billing-${dateRange.label}-${timestamp}.xlsm`

        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
            {
                name: fileName,
                parentReference: { id: folder.data.id }
            },
            { validateStatus: s => s === 202 }
        )

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const excelFile = children.data.value.find(f => f.name === fileName)

        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({
            documentId: excelFile.id,
            editUrl: excelFile.webUrl,
            fileName
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create BTr Janitorial billing' })
    }
}

export async function setupBtrJanitorialBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { dateRange, soaNo_JANITORIAL, soaNo_HAULER, soaNo_TFMCD, soaNo_OVERTIME, acctAsst, bcuChief } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const jSheetName = `Janitorial Billing ${dateRange.sheetLabel}`

        const renameBatch = [
            {
                id: 'rename-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{jBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: jSheetName }
            }
        ]

        await graphBatchRequest(renameBatch, sessionId)

        const dateBatch = [
            {
                id: 'date-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${jSheetName}')/range(address='A4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['for the period ' + dateRange.label]] }
            },
            {
                id: 'date-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('JANITORIAL')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['FOR THE PERIOD OF ' + dateRange.label]] }
            },
            {
                id: 'date-3',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('JANITORIAL')/range(address='G6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_JANITORIAL}`]] }
            },
            {
                id: 'date-4',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('BTr-HAULER')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['FOR THE PERIOD OF ' + dateRange.label]] }
            },
            {
                id: 'date-5',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('BTr-HAULER')/range(address='G6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_HAULER}`]] }
            },
            {
                id: 'date-6',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('BTr-TFMCD')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['FOR THE PERIOD OF ' + dateRange.label]] }
            },
            {
                id: 'date-7',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('BTr-TFMCD')/range(address='G6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_TFMCD}`]] }
            },
            {
                id: 'date-8',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('JANITORIAL OVERTIME')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [['FOR THE PERIOD OF ' + dateRange.label]] }
            },
            {
                id: 'date-9',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('JANITORIAL OVERTIME')/range(address='G6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_OVERTIME}`]] }
            }
        ]

        await graphBatchRequest(dateBatch, sessionId)

        await replacePlaceholdersInWorksheets(fileId, sessionId, SITE_ID, {
            acctAsst: acctAsst.toUpperCase(),
            bcuChief: bcuChief.toUpperCase()
        })

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'BTr Janitorial billing setup complete' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup BTr Janitorial billing' })
    }
}

export async function getBtrJanitorialTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params

        const jRes = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('jBillingTable')/rows`
        )

        res.json({
            jBilling: jRes.data.value.map(r => ({ index: r.index, values: r.values[0] }))
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to read BTr Janitorial billing tables' })
    }
}

export async function saveBtrJanitorialTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { jBillingRows } = req.body

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const JBILLING_FORMULA_INDICES = [0, 2, 3, 4, 5, 6]

        function buildBatchRequests(rows, tableName, formulaIndices) {
            return rows.map(row => {
                const values = row.values.map((val, i) =>
                    formulaIndices.includes(i) ? null : val
                )
                return {
                    id: `${tableName}-${row.index}`,
                    method: 'PATCH',
                    url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/itemAt(index=${row.index})`,
                    headers: { 'Content-Type': 'application/json' },
                    body: { values: [values] }
                }
            })
        }

        const jBatch = buildBatchRequests(jBillingRows, 'jBillingTable', JBILLING_FORMULA_INDICES)

        for (let i = 0; i < jBatch.length; i += 20) {
            const chunk = jBatch.slice(i, i + 20)
            await graphBatchRequest(chunk, sessionId)
        }

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'BTr Janitorial billing data saved successfully' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to save BTr Janitorial billing data' })
    }
}

// ==========================================
// BTR SUPPLIES BILLING FUNCTIONS
// ==========================================

export async function createBtrSuppliesBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, month, year } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${month.toUpperCase()} BTR JANITORIAL, UTILITY & SUPPLIES ${year}-${timestamp}.xlsx`

        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${templateId}/copy`,
            {
                name: fileName,
                parentReference: { id: folder.data.id }
            },
            { validateStatus: s => s === 202 }
        )

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const excelFile = children.data.value.find(f => f.name === fileName)

        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({
            documentId: excelFile.id,
            editUrl: excelFile.webUrl,
            fileName
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create BTr supplies billing' })
    }
}

export async function setupBtrSuppliesBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const {
            month,
            year,
            particulars,
            billingMonth,
            period1,
            period2,
            mAmount1,
            mAmount2,
            sAmount,
            aaName,
            bcuChief,
            supplyRows
        } = req.body

        const now = new Date()
        const months = ['January', 'February', 'March', 'April', 'May', 'June',
                        'July', 'August', 'September', 'October', 'November', 'December']
        const dateCreated = `${months[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`

        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )

        const sessionId = session.data.id

        const worksheetsRes = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        const templateSheet = worksheetsRes.data.value.find(w => w.name === '{monthYear}')
        const sheetName = `${month.toUpperCase()} ${year}`

        if (templateSheet) {
            await graphRequest(
                'PATCH',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/${templateSheet.id}`,
                { name: sheetName },
                { headers: { 'workbook-session-id': sessionId } }
            )
        }

        const cellUpdates = [
            ['C12', particulars],
            ['C13', billingMonth],
            ['C15', dateCreated],
            ['C23', period1],
            ['C24', period2],
            ['E23', mAmount1],
            ['E24', mAmount2],
            ['E26', sAmount],
            ['A38', aaName.toUpperCase()],
            ['E38', bcuChief.toUpperCase()]
        ]

        const batchRequests = cellUpdates.map(([cell, value], index) => ({
            id: `supplies-${index + 1}`,
            method: 'PATCH',
            url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheetName}')/range(address='${cell}')`,
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[value]] }
        }))

        await graphBatchRequest(batchRequests, sessionId)

        if (Array.isArray(supplyRows) && supplyRows.length > 0) {
            for (let i = 0; i < supplyRows.length; i++) {
                await graphRequest(
                    'POST',
                    `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheetName}')/range(address='A27:E27')/insert`,
                    { shift: 'Down' },
                    { headers: { 'workbook-session-id': sessionId } }
                )
            }

            const rowBatch = supplyRows.map((row, index) => ({
                id: `row-${index + 1}`,
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheetName}')/range(address='A${27 + index}:E${27 + index}')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[row.field, null, null, null, row.amount]] }
            }))

            for (let i = 0; i < rowBatch.length; i += 20) {
                const chunk = rowBatch.slice(i, i + 20)
                await graphBatchRequest(chunk, sessionId)
            }

            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheetName}')/range(address='A${27 + supplyRows.length}:E${27 + supplyRows.length}')/insert`,
                { shift: 'Down' },
                { headers: { 'workbook-session-id': sessionId } }
            )
        }

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' },
            { headers: { 'workbook-session-id': sessionId } }
        )

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )

        res.json({ message: 'BTr supplies billing setup complete' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup BTr supplies billing' })
    }
}

// ==========================================
// DOF BILLING FUNCTIONS
// ==========================================

async function findDofTemplate(code, templateName) {
    const SITE_ID = process.env.SHAREPOINT_SITE_ID
    const response = await graphRequest(
        'GET',
        `/sites/${SITE_ID}/drive/root:/Templates/${code}:/children`
    )
    return response.data.value.find(f => f.name === templateName)
}

export async function createDofTimekeeping(req, res) {
    try {
        const { code } = req.params
        const { dateRange, year, month, billingPeriod } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const periodLabel = billingPeriod || dateRange.sheetLabel?.replace(/\s+/g, '-')
        const suffix = `${month}-${periodLabel}-${year}-${timestamp}`

        const folder = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
        )

        const prefixes = {
            jan: `A_JAN-${suffix}`,
            oms: `B_OMS-${suffix}`,
            man: `C_MAN-${suffix}`,
        }

        // Reuse the newest existing draft per category when one already
        // exists for the requested billing period, so generating the same
        // period twice never creates duplicate timekeeping files.
        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const wanted = { month, period: billingPeriod, year }
        const prefixByCategory = { jan: 'A_JAN', oms: 'B_OMS', man: 'C_MAN' }

        const findExistingForPeriod = category =>
            children.data.value
                .filter(f => {
                    const parsed = parseDofTimekeepingFileName(f.name)
                    return (
                        parsed &&
                        parsed.prefix === prefixByCategory[category] &&
                        parsed.month.toLowerCase() === String(wanted.month).toLowerCase() &&
                        parsed.period === wanted.period &&
                        parsed.year === String(wanted.year)
                    )
                })
                .sort((a, b) => new Date(b.lastModifiedDateTime) - new Date(a.lastModifiedDateTime))[0]

        const files = {}

        for (const [key, templateName] of Object.entries(DOF_TEMPLATES.timekeeping)) {
            const existing = billingPeriod ? findExistingForPeriod(key) : null

            if (existing) {
                files[key] = {
                    documentId: existing.id,
                    editUrl: existing.webUrl,
                    fileName: existing.name,
                    created: false
                }
                continue
            }

            const template = await findDofTemplate(code, templateName)
            if (!template) {
                throw new Error(`Timekeeping template ${templateName} not found`)
            }

            const fileName = `${prefixes[key]}.xlsx`

            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${template.id}/copy`,
                {
                    name: fileName,
                    parentReference: { id: folder.data.id }
                },
                { validateStatus: s => s === 202 }
            )

            await new Promise(r => setTimeout(r, 5000))

            const categoryChildren = await graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
            )

            const excelFile = categoryChildren.data.value.find(f => f.name === fileName)

            if (!excelFile) {
                throw new Error(`Copied timekeeping file ${fileName} not found`)
            }

            files[key] = {
                documentId: excelFile.id,
                editUrl: excelFile.webUrl,
                fileName,
                created: true
            }
        }

        res.json(files)

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create DOF timekeeping files' })
    }
}

/**
 * Copies DOF-BILLING-TEMPLATE.xlsm into BillingLetterDrafts/{code}/ with a
 * period-stamped name ({CODE}-BILLING-{label}-{HHMMSS}.xlsm) and returns the
 * new workbook's drive item info.
 */
async function copyDofBillingTemplate(code, dateRange) {
    const SITE_ID = process.env.SHAREPOINT_SITE_ID

    const template = await findDofTemplate(code, DOF_TEMPLATES.billing)
    if (!template) {
        throw new Error(`Billing template ${DOF_TEMPLATES.billing} not found`)
    }

    const now = new Date()
    const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
    const fileName = `${code.toUpperCase()}-BILLING-${dateRange.label}-${timestamp}.xlsm`

    const folder = await graphRequest(
        'GET',
        `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`
    )

    await graphRequest(
        'POST',
        `/sites/${SITE_ID}/drive/items/${template.id}/copy`,
        {
            name: fileName,
            parentReference: { id: folder.data.id }
        },
        { validateStatus: s => s === 202 }
    )

    await new Promise(r => setTimeout(r, 5000))

    const children = await graphRequest(
        'GET',
        `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
    )

    const excelFile = children.data.value.find(f => f.name === fileName)

    if (!excelFile) throw new Error('Copied DOF billing file not found')

    return {
        documentId: excelFile.id,
        editUrl: excelFile.webUrl,
        fileName
    }
}

export async function createDofBilling(req, res) {
    try {
        const { code } = req.params
        const { dateRange } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        // Reuse the newest existing draft for the requested period so
        // generating the same period twice never creates a duplicate
        // billing file (same resolution the save path applies).
        const children = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
        )

        const prefix = `${code.toUpperCase()}-BILLING-${dateRange.label}-`
        const existing = children.data.value
            .filter(f => f.name.startsWith(prefix))
            .sort((a, b) => new Date(b.lastModifiedDateTime) - new Date(a.lastModifiedDateTime))[0]

        if (existing) {
            res.json({
                documentId: existing.id,
                editUrl: existing.webUrl,
                fileName: existing.name,
                created: false
            })
            return
        }

        const billing = await copyDofBillingTemplate(code, dateRange)

        res.json({ ...billing, created: true })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create DOF billing file' })
    }
}

/**
 * Replaces {placeholder} tokens in a DOF billing workbook (e.g. {billingPeriod},
 * {soaNo}, {acctAsst}, {bcuChief}).
 * Scans each worksheet's used range via its `formulas` matrix — only literal
 * string cells (not starting with '=') containing a token are rewritten, so
 * formula cells are never clobbered. Matched cells are written back in batches
 * of 20 inside a single workbook session, followed by a full recalculation.
 *
 * @param {string} fileId - SharePoint drive item ID of the billing workbook
 * @param {Record<string, string>} replacements - Map of '{token}' -> replacement text
 * @param {string[]} [sheets] - Optional worksheet name filter (case-insensitive); all sheets when omitted
 */
async function replaceDofPlaceholders(fileId, replacements, sheets = null) {
    const SITE_ID = process.env.SHAREPOINT_SITE_ID
    const keys = Object.keys(replacements).filter(k => k)
    if (keys.length === 0) return

    const colLetter = i => {
        let s = ''
        i += 1
        while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26) }
        return s
    }

    const session = await graphRequest(
        'POST',
        `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
        { persistChanges: true }
    )
    const sessionId = session.data.id

    try {
        const worksheetsRes = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets`,
            null,
            { headers: { 'workbook-session-id': sessionId } }
        )
        let sheetNames = worksheetsRes.data.value.map(w => w.name)
        if (sheets) {
            const wanted = new Set(sheets.map(s => s.toLowerCase()))
            sheetNames = sheetNames.filter(n => wanted.has(n.toLowerCase()))
        }

        const writes = []
        for (const sheet of sheetNames) {
            const rangeRes = await graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheet}')/usedRange`,
                null,
                { headers: { 'workbook-session-id': sessionId } }
            )
            const formulas = rangeRes.data.formulas
            if (!formulas) continue
            const rowOffset = rangeRes.data.rowIndex ?? 0
            const colOffset = rangeRes.data.columnIndex ?? 0

            for (let r = 0; r < formulas.length; r++) {
                for (let c = 0; c < formulas[r].length; c++) {
                    const cell = formulas[r][c]
                    if (typeof cell !== 'string' || cell.startsWith('=')) continue
                    let newText = cell
                    for (const key of keys) {
                        if (newText.includes(key)) newText = newText.split(key).join(replacements[key])
                    }
                    if (newText !== cell) {
                        writes.push({
                            id: `${sheet}-${rowOffset + r}-${colOffset + c}`,
                            method: 'PATCH',
                            url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheet}')/range(address='${colLetter(colOffset + c)}${rowOffset + r + 1}')`,
                            headers: { 'Content-Type': 'application/json' },
                            body: { values: [[newText]] }
                        })
                    }
                }
            }
        }

        for (let i = 0; i < writes.length; i += 20) {
            await graphBatchRequest(writes.slice(i, i + 20), sessionId)
        }

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' },
            { headers: { 'workbook-session-id': sessionId } }
        )
    } finally {
        try {
            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
                null,
                { headers: { 'workbook-session-id': sessionId } }
            )
        } catch (err) {
            console.warn('Failed to close DOF placeholder session:', err?.response?.data || err.message)
        }
    }
}

/**
 * Lists DOF billing draft files from SharePoint (BillingLetterDrafts/DOF),
 * newest first, for the standalone signatories component's file picker
 * 
 * @param {import('express').Request} req - Request with no required params
 * @param {import('express').Response} res - Response with array of { id, name, lastModifiedDateTime, webUrl }
 */
export async function listDofBillingDrafts(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const response = await graphRequest(
            'GET',
            `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/DOF:/children`
        )

        const drafts = response.data.value
            .filter(f => f.name.startsWith('DOF-BILLING-'))
            .sort((a, b) => new Date(b.lastModifiedDateTime) - new Date(a.lastModifiedDateTime))
            .map(f => ({ id: f.id, name: f.name, lastModifiedDateTime: f.lastModifiedDateTime, webUrl: f.webUrl }))

        res.json(drafts)
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to list DOF billing drafts' })
    }
}

/**
 * Computes every period-derived label used when setting up DOF billing
 * and timekeeping workbooks. Falls back to the dateRange label parts
 * when explicit year/month/period values are not supplied.
 */
function computeDofPeriodLabels({ dateRange, year, month, billingPeriod }) {
    const fullMonth = month || dateRange.label.split(' ')[0]
    const period = billingPeriod || dateRange.label.split(' ')[1].replace(',', '')
    const yr = year || dateRange.label.split(' ')[2]
    const threeLetterMonth = fullMonth.substring(0, 3).toUpperCase()

    const janOmsPeriodLabel = `FOR THE PERIOD ${fullMonth} ${period}, ${yr}`
    const manPeriodLabel = `FOR THE PERIOD ${threeLetterMonth} ${period}, ${yr}`
    const twoDigitPeriod = period.split('-').map(d => String(d).padStart(2, '0')).join('-')
    const billingPeriodLabel = `for the period ${fullMonth.toUpperCase()} ${twoDigitPeriod}, ${yr}`

    return {
        fullMonth,
        period,
        yr,
        threeLetterMonth,
        billingPeriodLabel,
        categoryPeriodLabels: {
            jan: janOmsPeriodLabel,
            oms: janOmsPeriodLabel,
            man: manPeriodLabel,
        },
        billingSheetNames: {
            jan: `JAN ${threeLetterMonth} ${period} ${yr}`,
            oms: `OMS ${threeLetterMonth} ${period} ${yr}`,
            man: `MAN ${threeLetterMonth} ${period} ${yr}`,
        },
    }
}

/**
 * Applies the billing-file half of the DOF setup: renames the three
 * billing worksheets to their period sheet names and replaces the
 * {billingPeriod} placeholder token across the workbook.
 */
async function applyDofBillingSetup(billingId, period) {
    const SITE_ID = process.env.SHAREPOINT_SITE_ID
    const { billingSheetNames, billingPeriodLabel } = computeDofPeriodLabels(period)

    const session = await graphRequest(
        'POST',
        `/sites/${SITE_ID}/drive/items/${billingId}/workbook/createSession`,
        { persistChanges: true }
    )

    const sessionId = session.data.id

    const worksheetsRes = await graphRequest(
        'GET',
        `/sites/${SITE_ID}/drive/items/${billingId}/workbook/worksheets`,
        null,
        { headers: { 'workbook-session-id': sessionId } }
    )
    const sheetNames = worksheetsRes.data.value.map(w => w.name)

    // Rename only when the sheet still carries its template source
    // name and the period name is not present yet, so re-running
    // setup on an already-set-up (reused) billing file is a no-op
    // instead of a failed batch request against a missing sheet.
    const renameBatch = Object.entries(DOF_SOURCE_SHEETS.billing)
        .filter(([category, sourceSheet]) => {
            const hasSource = sheetNames.some(n => n.toLowerCase() === sourceSheet.toLowerCase())
            const hasTarget = sheetNames.some(n => n.toLowerCase() === billingSheetNames[category].toLowerCase())
            return hasSource && !hasTarget
        })
        .map(([category, sourceSheet]) => ({
            id: `rename-${category}`,
            method: 'PATCH',
            url: `/sites/${SITE_ID}/drive/items/${billingId}/workbook/worksheets('${sourceSheet}')`,
            headers: { 'Content-Type': 'application/json' },
            body: { name: billingSheetNames[category] }
        }))

    if (renameBatch.length > 0) {
        await graphBatchRequest(renameBatch, sessionId)
    }

    await graphRequest(
        'POST',
        `/sites/${SITE_ID}/drive/items/${billingId}/workbook/application/calculate`,
        { calculationType: 'Full' },
        { headers: { 'workbook-session-id': sessionId } }
    )

    await graphRequest(
        'POST',
        `/sites/${SITE_ID}/drive/items/${billingId}/workbook/closeSession`,
        null,
        { headers: { 'workbook-session-id': sessionId } }
    )

    // Replace {billingPeriod} tokens across the billing workbook. Runs after
    // the renames above since the helper lists worksheets fresh.
    await replaceDofPlaceholders(billingId, { [DOF_PLACEHOLDERS.billingPeriod]: billingPeriodLabel })
}

export async function setupDofBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { billingId } = req.params
        const { dateRange, timekeepingFiles, year, month, billingPeriod } = req.body

        const labels = computeDofPeriodLabels({ dateRange, year, month, billingPeriod })

        async function setupTimekeepingFile(fileId, category) {
            const sourceSheet = DOF_SOURCE_SHEETS.timekeeping[category]

            const session = await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
                { persistChanges: true }
            )

            const sessionId = session.data.id

            const worksheetsRes = await graphRequest(
                'GET',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets`,
                null,
                { headers: { 'workbook-session-id': sessionId } }
            )
            const availableSheets = worksheetsRes.data.value.map(w => w.name)

            const matchedSource = availableSheets.find(name => name.toLowerCase() === sourceSheet.toLowerCase())
            if (!matchedSource) {
                console.error(`[DOF] Worksheet '${sourceSheet}' not found in timekeeping file ${fileId}. Available sheets:`, availableSheets)
                throw new Error(`Worksheet '${sourceSheet}' not found in timekeeping file`)
            }

            const periodLabel = labels.categoryPeriodLabels[category]
            const periodSheetCandidates = ['Summary of Timekeep', 'BUDGET UTILIZATION']
            if (category === 'jan') {
                periodSheetCandidates.push('TARDINESS REPORT')
            }

            const periodSheets = periodSheetCandidates.map(sheet => {
                const matched = availableSheets.find(name => name.toLowerCase() === sheet.toLowerCase())
                if (!matched) {
                    console.warn(`[DOF] Worksheet '${sheet}' not found in timekeeping file ${fileId}`)
                }
                return matched
            }).filter(Boolean)

            const periodBatch = [
                ...periodSheets.map(sheet => ({
                    id: `period-label-${category}-${sheet}`,
                    method: 'PATCH',
                    url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheet}')/range(address='A3')`,
                    headers: { 'Content-Type': 'application/json' },
                    body: { values: [[periodLabel]] }
                }))
            ]

            if (periodBatch.length > 0) {
                await graphBatchRequest(periodBatch, sessionId)
            }

            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
                { calculationType: 'Full' },
                { headers: { 'workbook-session-id': sessionId } }
            )

            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
                null,
                { headers: { 'workbook-session-id': sessionId } }
            )
        }

        await applyDofBillingSetup(billingId, { dateRange, year, month, billingPeriod })

        if (timekeepingFiles) {
            for (const [category, fileId] of Object.entries(timekeepingFiles)) {
                if (!fileId) continue
                await setupTimekeepingFile(fileId, category)
            }
        }

        res.json({ message: 'DOF billing setup complete' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup DOF billing' })
    }
}

export async function getDofTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const billingId = req.params.fileId
        const { janId, omsId, manId } = req.query

        const getAllRows = (fileId, tableName) => readTableRows(fileId, tableName, SITE_ID)

        const mapRows = rows => rows.map(r => ({ index: r.index, values: r.values[0] }))

        const [janRows, omsRows, manRows, janBillingRows, omsBillingRows, manBillingRows] = await Promise.all([
            getAllRows(janId, DOF_TABLES.jan),
            getAllRows(omsId, DOF_TABLES.oms),
            getAllRows(manId, DOF_TABLES.man),
            getAllRows(billingId, DOF_BILLING_TABLES.jan),
            getAllRows(billingId, DOF_BILLING_TABLES.oms),
            getAllRows(billingId, DOF_BILLING_TABLES.man),
        ])

        res.json({
            jan: mapRows(janRows),
            oms: mapRows(omsRows),
            man: mapRows(manRows),
            janBilling: mapRows(janBillingRows),
            omsBilling: mapRows(omsBillingRows),
            manBilling: mapRows(manBillingRows),
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to read DOF billing tables' })
    }
}

/**
 * Writes one DOF table target (a timekeeping table or a billing
 * aggregate table) back to its workbook.
 *
 * Formula-protected columns are nulled so Excel recomputes them,
 * rows flagged `unmatched` are appended via rows/add, duplicate row
 * indices collapse to a single write, and — with diffWrite — rows
 * whose current values already match are skipped. The workbook is
 * saved in one persistChanges session with requests batched 20 at a
 * time, a 1s pause between chunks and a session refresh every 30s,
 * followed by a full recalculation.
 *
 * Files are saved strictly sequentially. Measured on a 3,884-row
 * save, running the files concurrently produced 68 FileOpenHost
 * throttles, pinned the limiter at concurrency 1 and took 2,573s -
 * worse than the serialized version. The workbook host has a hard
 * write ceiling that does not self-regulate, so pacing here is
 * load-bearing, not wasteful.
 *
 * @param {string} SITE_ID
 * @param {{ fileId: string, tableName: string, rows: any[], formulaIndices: number[], dayFormulaIndices: number[] | null }} target
 * @param {boolean} [diffWrite]
 * @returns {Promise<{ written: number, unmatchedAdded: number, skipped: number, ms: number }>}
 */
async function writeDofTableRows(SITE_ID, target, diffWrite = false) {
    const { fileId, tableName, rows, formulaIndices, dayFormulaIndices } = target
    const startedAt = Date.now()

    const createSession = async () => {
        const session = await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`,
            { persistChanges: true }
        )
        return session.data.id
    }

    const refreshSession = async sessionId => {
        try {
            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
                null,
                { headers: { 'workbook-session-id': sessionId } }
            )
        } catch (err) {
            console.warn('Failed to close expired DOF workbook session:', err?.response?.data || err.message)
        }
        return createSession()
    }

    // Batch ids must be unique: a repeated id makes Graph reject the whole
    // $batch, which would lose every row in that chunk. Two employees
    // resolving to the same billing row would otherwise collide here.
    const seenIds = new Set()
    let duplicateRequestsCollapsed = 0
    let unmatchedAdded = 0
    let skipped = 0
    const requests = []

    /**
     * Current on-disk values by row index. Read fresh at save time
     * rather than reusing the frontend's load-time snapshot: a save
     * that fails part-way leaves rows written that the snapshot knows
     * nothing about, and diffing against it would skip those rows and
     * silently keep the wrong values.
     *
     * Null when the read fails, which disables diffing entirely rather
     * than diffing against a partial map - a row missing from a partial
     * map would otherwise look unchanged.
     */
    let currentRows = null
    if (diffWrite && rows.length > 0) {
        try {
            currentRows = new Map(
                (await readTableRows(fileId, tableName, SITE_ID)).map(r => [r.index, r.values?.[0] ?? []])
            )
        } catch (err) {
            console.warn('DOF diff baseline read failed; writing every row instead of diffing:', err?.response?.data || err.message)
            currentRows = null
        }
    }

    for (const row of rows) {
        const protectedIndices = row.type === 'day' && dayFormulaIndices
            ? dayFormulaIndices
            : formulaIndices
        const values = row.values.map((val, i) =>
            protectedIndices.includes(i) ? null : val
        )

        // Unmatched employees have no template row; append them instead so
        // their hours survive into the file for manual reconciliation.
        if (row.unmatched) {
            requests.push({
                id: `${tableName}-unmatched-${unmatchedAdded++}`,
                method: 'POST',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/add`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [values] }
            })
            continue
        }

        const id = `${tableName}-${row.index}`
        if (seenIds.has(id)) {
            duplicateRequestsCollapsed++
            continue
        }
        seenIds.add(id)

        // Skip the write when the row already holds these values.
        //
        // Only compared outside formula-protected indices: those are
        // nulled above and recomputed by Excel, so the computed side is
        // meaningless there and would compare unequal every time.
        //
        // An index missing from the baseline means "cannot prove it is
        // unchanged", so it is written - never treat unknown as unchanged.
        if (currentRows) {
            const existing = currentRows.get(row.index)
            const comparable = values.map((val, i) =>
                protectedIndices.includes(i) ? existing?.[i] ?? null : val
            )
            if (existing && valuesEqual(comparable, existing)) {
                skipped++
                continue
            }
        }

        requests.push({
            id,
            method: 'PATCH',
            url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/itemAt(index=${row.index})`,
            headers: { 'Content-Type': 'application/json' },
            body: { values: [values] }
        })
    }

    if (duplicateRequestsCollapsed > 0) {
        console.warn(`DOF save: collapsed ${duplicateRequestsCollapsed} duplicate row request(s) - two employees resolved to the same billing row`)
    }

    let sessionId = await createSession()
    let lastRefresh = Date.now()

    const onRefresh = async () => {
        sessionId = await refreshSession(sessionId)
        lastRefresh = Date.now()
        return sessionId
    }

    try {
        for (let i = 0; i < requests.length; i += 20) {
            if (Date.now() - lastRefresh > 30000) {
                await onRefresh()
            }

            const chunk = requests.slice(i, i + 20)
            await graphBatchRequest(chunk, sessionId, { refreshSession: onRefresh })

            if (i + 20 < requests.length) {
                await new Promise(r => setTimeout(r, 1000))
            }
        }

        await graphRequest(
            'POST',
            `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`,
            { calculationType: 'Full' },
            { headers: { 'workbook-session-id': sessionId } }
        )
    } finally {
        try {
            await graphRequest(
                'POST',
                `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`,
                null,
                { headers: { 'workbook-session-id': sessionId } }
            )
        } catch (err) {
            console.warn('Failed to close DOF workbook session:', err?.response?.data || err.message)
        }
    }

    return { written: requests.length, unmatchedAdded, skipped, ms: Date.now() - startedAt }
}

export async function saveDofTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const billingId = req.params.fileId
        const { janRows, omsRows, manRows, janBillingRows, omsBillingRows, manBillingRows, timekeepingFiles, diffWrite } = req.body

        // Timekeeping rows use block/day formula protection; billing rows carry
        // per-employee aggregates and only protect the billing formula columns.
        const categories = [
            { rows: janRows, tableName: DOF_TABLES.jan, fileId: timekeepingFiles?.jan, formulaIndices: DOF_FORMULA_INDICES.jan, dayFormulaIndices: DOF_DAY_FORMULA_INDICES.jan },
            { rows: omsRows, tableName: DOF_TABLES.oms, fileId: timekeepingFiles?.oms, formulaIndices: DOF_FORMULA_INDICES.oms, dayFormulaIndices: DOF_DAY_FORMULA_INDICES.oms },
            { rows: manRows, tableName: DOF_TABLES.man, fileId: timekeepingFiles?.man, formulaIndices: DOF_FORMULA_INDICES.man, dayFormulaIndices: DOF_DAY_FORMULA_INDICES.man },
            { rows: janBillingRows, tableName: DOF_BILLING_TABLES.jan, fileId: billingId, formulaIndices: DOF_BILLING_FORMULA_INDICES.jan, dayFormulaIndices: null },
            { rows: omsBillingRows, tableName: DOF_BILLING_TABLES.oms, fileId: billingId, formulaIndices: DOF_BILLING_FORMULA_INDICES.oms, dayFormulaIndices: null },
            { rows: manBillingRows, tableName: DOF_BILLING_TABLES.man, fileId: billingId, formulaIndices: DOF_BILLING_FORMULA_INDICES.man, dayFormulaIndices: null },
        ]

        let unmatchedRowsAdded = 0
        let skippedRows = 0
        const saveStartedAt = Date.now()
        const fileTimings = []

        for (const category of categories) {
            if (!category.fileId || !category.rows || category.rows.length === 0) {
                continue
            }

            const result = await writeDofTableRows(SITE_ID, category, diffWrite)
            unmatchedRowsAdded += result.unmatchedAdded
            skippedRows += result.skipped
            fileTimings.push({
                fileId: category.fileId,
                tableName: category.tableName,
                rows: result.written,
                ms: result.ms,
            })
        }

        const totalWritten = fileTimings.reduce((n, t) => n + t.rows, 0)

        console.info(
            `DOF save: ${totalWritten} row(s) across ${new Set(fileTimings.map(t => t.fileId)).size} file(s) in ${Date.now() - saveStartedAt}ms; ` +
            `written: ${totalWritten}, skipped unchanged: ${skippedRows}${diffWrite ? '' : ' (diff off)'}; ` +
            `per-file: ${JSON.stringify(fileTimings)}`
        )

        res.json({
            message: 'DOF billing data saved successfully',
            ...(unmatchedRowsAdded > 0 ? { unmatchedRowsAdded } : {}),
            ...(skippedRows > 0 ? { skippedRows } : {}),
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({
            message: 'Failed to save DOF billing data',
            // Surface the failing request ids so a rejected batch (e.g. duplicate
            // or out-of-range row index) can be traced instead of guessed at.
            failedRequests: err?.failedRequests ?? null,
        })
    }
}

/**
 * Parses a DOF billing file name
 * ({CODE}-BILLING-{Month} {start}-{end}, {year}-{HHMMSS}.xlsm)
 * into its period parts. Returns the raw label even when the
 * label itself cannot be parsed, so callers can still compare
 * labels as strings. Returns null when the name is not a DOF
 * billing draft at all.
 */
function parseDofBillingFileName(name) {
    const match = String(name ?? '').match(/^(.*)-BILLING-(.+)-[^-]+\.xlsm$/)
    if (!match) return null

    const labelMatch = match[2].match(/^([A-Za-z]+) (\d{1,2})-(\d{1,2}), (\d{4})$/)
    if (!labelMatch) return { code: match[1], label: match[2], period: null }

    return {
        code: match[1],
        label: match[2],
        period: {
            month: labelMatch[1],
            period: `${labelMatch[2]}-${labelMatch[3]}`,
            year: labelMatch[4],
        },
    }
}

/**
 * Parses a DOF timekeeping file name
 * ({PREFIX}-{Month}-{start}-{end}-{year}-{HHMMSS}.xlsx, e.g.
 * A_JAN-October-1-15-2025-143022.xlsx) into its period parts.
 * The prefix identifies the category (A_JAN/B_OMS/C_MAN).
 * Returns null when the name is not a DOF timekeeping draft.
 */
function parseDofTimekeepingFileName(name) {
    const match = String(name ?? '').match(
        /^(A_JAN|B_OMS|C_MAN)-([A-Za-z]+)-(\d{1,2})-(\d{1,2})-(\d{4})-\d+\.xlsx$/
    )
    if (!match) return null

    return {
        prefix: match[1],
        month: match[2],
        period: `${match[3]}-${match[4]}`,
        year: match[5],
    }
}

/** Fetches a drive item's metadata (name, webUrl, ...) by id. */
async function getDofDriveItem(fileId) {
    const SITE_ID = process.env.SHAREPOINT_SITE_ID
    const response = await graphRequest(
        'GET',
        `/sites/${SITE_ID}/drive/items/${fileId}`
    )
    return response.data
}

/**
 * Resolves the billing file that owns the requested billing
 * period.
 *
 * The current billing file is kept when its period - parsed from
 * its period-stamped file name - matches the requested one.
 * Otherwise the newest existing draft for that period is reused,
 * and only when no draft exists yet is a new billing file
 * generated (template copy plus full setup: sheet renames,
 * period labels, {billingPeriod} token replacement).
 *
 * @param {{ code: string, currentBillingId: string, dateRange: { label: string }, year: number, month: string, billingPeriod: string }} args
 * @returns {Promise<{ documentId: string, editUrl: string, fileName: string, created: boolean }>}
 */
async function resolveDofBillingFile({ code, currentBillingId, dateRange, year, month, billingPeriod }) {
    const SITE_ID = process.env.SHAREPOINT_SITE_ID

    const samePeriod = (a, b) =>
        a && b &&
        a.month.toLowerCase() === b.month.toLowerCase() &&
        a.period === b.period &&
        a.year === String(b.year)

    const wanted = { month, period: billingPeriod, year }

    const currentItem = await getDofDriveItem(currentBillingId)
    const parsed = parseDofBillingFileName(currentItem?.name)

    if (samePeriod(parsed?.period, wanted) || parsed?.label === dateRange.label) {
        return { documentId: currentBillingId, editUrl: currentItem.webUrl, fileName: currentItem.name, created: false }
    }

    const children = await graphRequest(
        'GET',
        `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`
    )

    const prefix = `${code.toUpperCase()}-BILLING-${dateRange.label}-`
    const existing = children.data.value
        .filter(f => f.name.startsWith(prefix))
        .sort((a, b) => new Date(b.lastModifiedDateTime) - new Date(a.lastModifiedDateTime))[0]

    if (existing) {
        return { documentId: existing.id, editUrl: existing.webUrl, fileName: existing.name, created: false }
    }

    const billing = await copyDofBillingTemplate(code, dateRange)
    await applyDofBillingSetup(billing.documentId, { dateRange, year, month, billingPeriod })

    return { ...billing, created: true }
}

const DOF_CATEGORIES = ['jan', 'oms', 'man']

/**
 * Saves ONE DOF timekeeping category (jan, oms or man): the
 * category's rows to its timekeeping workbook, and the
 * category's billing aggregates to the billing file that owns
 * the requested billing period - generating (or reusing) a
 * billing file for that period when the current billing file
 * was generated for a different one.
 */
export async function saveDofCategoryTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId, category } = req.params
        const {
            rows, billingRows, timekeepingFileId, code,
            dateRange, year, month, billingPeriod, diffWrite,
        } = req.body

        if (!DOF_CATEGORIES.includes(category)) {
            return res.status(400).json({ message: `Unknown DOF category: ${category}` })
        }

        if (Array.isArray(rows) && rows.length > 0 && !timekeepingFileId) {
            return res.status(400).json({ message: 'timekeepingFileId is required when timekeeping rows are present' })
        }

        if (Array.isArray(billingRows) && billingRows.length > 0 && (!dateRange?.label || !year || !month || !billingPeriod)) {
            return res.status(400).json({ message: 'dateRange, year, month and billingPeriod are required when billing rows are present' })
        }

        let unmatchedRowsAdded = 0
        let skippedRows = 0
        let billingFile = null

        // Timekeeping rows first, then the billing aggregates - the
        // same file order the combined save used.
        if (Array.isArray(rows) && rows.length > 0) {
            const result = await writeDofTableRows(SITE_ID, {
                fileId: timekeepingFileId,
                tableName: DOF_TABLES[category],
                rows,
                formulaIndices: DOF_FORMULA_INDICES[category],
                dayFormulaIndices: DOF_DAY_FORMULA_INDICES[category],
            }, diffWrite)
            unmatchedRowsAdded += result.unmatchedAdded
            skippedRows += result.skipped
        }

        if (Array.isArray(billingRows) && billingRows.length > 0) {
            billingFile = await resolveDofBillingFile({
                code: code || 'DOF',
                currentBillingId: fileId,
                dateRange, year, month, billingPeriod,
            })

            const result = await writeDofTableRows(SITE_ID, {
                fileId: billingFile.documentId,
                tableName: DOF_BILLING_TABLES[category],
                rows: billingRows,
                formulaIndices: DOF_BILLING_FORMULA_INDICES[category],
                dayFormulaIndices: null,
            }, diffWrite)
            unmatchedRowsAdded += result.unmatchedAdded
            skippedRows += result.skipped
        }

        res.json({
            message: `${category.toUpperCase()} timekeeping data saved successfully`,
            ...(billingFile ? { billingFile: { documentId: billingFile.documentId, editUrl: billingFile.editUrl, fileName: billingFile.fileName } } : {}),
            ...(billingFile?.created ? { billingFileCreated: true } : {}),
            ...(unmatchedRowsAdded > 0 ? { unmatchedRowsAdded } : {}),
            ...(skippedRows > 0 ? { skippedRows } : {}),
        })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({
            message: `Failed to save DOF ${req.params.category} timekeeping data`,
            // Surface the failing request ids so a rejected batch (e.g.
            // duplicate or out-of-range row index) can be traced instead
            // of guessed at.
            failedRequests: err?.failedRequests ?? null,
        })
    }
}

export async function saveDofSignatories(req, res) {
    try {
        const { fileId } = req.params
        const { signatories } = req.body

        // Replace {soaNo}/{acctAsst}/{bcuChief} tokens per SOA sheet. The
        // JANITORIAL sheet uses the {accAsst} typo variant, covered by the
        // extra replacement key.
        for (const sheet of DOF_SOA_SHEETS) {
            const sig = signatories[sheet]
            if (!sig) continue

            await replaceDofPlaceholders(fileId, {
                [DOF_PLACEHOLDERS.soaNo]: `SOA NO. ${sig.soaNo}`,
                [DOF_PLACEHOLDERS.acctAsst]: sig.acctAsst.toUpperCase(),
                [DOF_PLACEHOLDERS.acctAsstAlt]: sig.acctAsst.toUpperCase(),
                [DOF_PLACEHOLDERS.bcuChief]: sig.bcuChief.toUpperCase(),
            }, [sheet])
        }

        res.json({ message: 'DOF signatories saved successfully' })

    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to save DOF signatories' })
    }
}

/**
 * Exports a SharePoint document as PDF using the Graph API's built-in conversion
 * Streams the PDF content directly to the client as an attachment
 * 
 * @param {import('express').Request} req - Request with params: { id } (SharePoint document ID)
 * @param {import('express').Response} res - Response with PDF binary stream (Content-Type: application/pdf)
 */
export async function exportToPdf(req, res) {
    const { id } = req.params
    const SITE_ID = process.env.SHAREPOINT_SITE_ID

    try {
        const pdf = await graphRequest(
            "GET",
            `/sites/${SITE_ID}/drive/items/${id}/content?format=pdf`
        )

        res.setHeader("Content-Type", "application/pdf")
        res.send(pdf.data)
    } catch (err) {
        console.log(err)
        res.status(500).json({ message: 'Failed to export PDF', err })
    }
}

// ==========================================
// DEPDEV CO BILLING FUNCTIONS
// ==========================================

function colLetter(colIndex) {
    let letter = ''
    let n = colIndex + 1
    while (n > 0) {
        const mod = (n - 1) % 26
        letter = String.fromCharCode(65 + mod) + letter
        n = Math.floor((n - 1) / 26)
    }
    return letter
}

async function replacePlaceholdersInWorksheets(fileId, sessionId, SITE_ID, placeholders) {
    // placeholders: { key: replacementValue }
    const sheetsRes = await graphRequest('GET', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets`)
    const sheetNames = (sheetsRes.data.value || []).map(s => s.name)

    const requests = []
    for (const sheetName of sheetNames) {
        let used
        try {
            used = await graphRequest('GET', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')/usedRange`)
        } catch (e) {
            continue
        }
        const values = used?.data?.values
        if (!Array.isArray(values)) continue
        for (let r = 0; r < values.length; r++) {
            const row = values[r]
            if (!Array.isArray(row)) continue
            for (let c = 0; c < row.length; c++) {
                const cell = row[c]
                if (typeof cell !== 'string') continue
                for (const [key, val] of Object.entries(placeholders)) {
                    if (cell.includes(`{${key}}`)) {
                        const addr = `${colLetter(c)}${r + 1}`
                        requests.push({
                            id: `ph-${sheetName}-${r}-${c}-${key}`,
                            method: 'PATCH',
                            url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${sheetName}')/range(address='${addr}')`,
                            headers: { 'Content-Type': 'application/json' },
                            body: { values: [[cell.replace(`{${key}}`, val)]] }
                        })
                    }
                }
            }
        }
    }

    for (let i = 0; i < requests.length; i += 20) {
        const chunk = requests.slice(i, i + 20)
        if (chunk.length) await graphBatchRequest(chunk, sessionId)
    }
}

export async function createDepdevCoBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, dateRange } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${code.toUpperCase()}-CO-Billing-${dateRange.label}-${timestamp}.xlsm`

        const folder = await graphRequest('GET', `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`)
        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${templateId}/copy`, {
            name: fileName,
            parentReference: { id: folder.data.id }
        }, { validateStatus: s => s === 202 })

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest('GET', `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`)
        const excelFile = children.data.value.find(f => f.name === fileName)
        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({ documentId: excelFile.id, editUrl: excelFile.webUrl, fileName })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create DepDev CO billing' })
    }
}

export async function setupDepdevCoBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { dateRange, month, year, billingPeriod, soaNo_OMS, soaNo_OVERTIME, acctAsst, bcuChief } = req.body

        const session = await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`, { persistChanges: true })
        const sessionId = session.data.id

        const mSheetName = `Manpower ${month} ${billingPeriod}, ${year}`

        // rename mBillingSheet placeholder -> mSheetName
        // We don't know original sheet name; assume '{mBillingSheet}'? Use common default 'mBillingSheet'
        // Try rename the sheet named 'mBillingSheet'
        try {
            await graphBatchRequest([{
                id: 'rename-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{mBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: mSheetName }
            }], sessionId)
        } catch (e) {
            // ignore if sheet name differs
        }

        const batch = [
            {
                id: 'date-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${mSheetName}')/range(address='A4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`for the period ${month} ${billingPeriod}, ${year}`]] }
            },
            {
                id: 'date-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV CO OMS')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`FOR THE PERIOD OF ${month.toUpperCase()} ${billingPeriod}, ${year}`]] }
            },
            {
                id: 'date-3',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV CO OMS')/range(address='G6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_OMS}`]] }
            },
            {
                id: 'date-4',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV CO (OVERTIME)')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`FOR THE PERIOD OF ${month.toUpperCase()} ${billingPeriod}, ${year}`]] }
            },
            {
                id: 'date-5',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV CO (OVERTIME)')/range(address='K6')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_OVERTIME}`]] }
            },
        ]
        await graphBatchRequest(batch, sessionId)

        // acctAsst / bcuChief search-and-replace across all worksheets
        await replacePlaceholdersInWorksheets(fileId, sessionId, SITE_ID, {
            acctAsst: acctAsst.toUpperCase(),
            bcuChief: bcuChief.toUpperCase()
        })

        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`, { calculationType: 'Full' })
        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } })

        res.json({ message: 'DepDev CO billing setup complete' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup DepDev CO billing' })
    }
}

export async function getDepdevCoTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const tRes = await graphRequest('GET', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('mBillingTable')/rows`)
        res.json({ billing: tRes.data.value.map(r => ({ index: r.index, values: r.values[0] })) })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to read DepDev CO billing tables' })
    }
}

export async function saveDepdevCoTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { billingRows } = req.body

        const session = await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`, { persistChanges: true })
        const sessionId = session.data.id

        const FORMULA_INDICES = [0, 1, 2, 3, 4, 5, 6]

        function buildBatchRequests(rows, tableName, formulaIndices) {
            return rows.map(row => {
                const values = row.values.map((val, i) => formulaIndices.includes(i) ? null : val)
                return {
                    id: `${tableName}-${row.index}`,
                    method: 'PATCH',
                    url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/itemAt(index=${row.index})`,
                    headers: { 'Content-Type': 'application/json' },
                    body: { values: [values] }
                }
            })
        }

        const batch = buildBatchRequests(billingRows, 'mBillingTable', FORMULA_INDICES)
        for (let i = 0; i < batch.length; i += 20) {
            const chunk = batch.slice(i, i + 20)
            await graphBatchRequest(chunk, sessionId)
        }

        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`, { calculationType: 'Full' })
        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } })

        res.json({ message: 'DepDev CO billing data saved successfully' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to save DepDev CO billing data' })
    }
}

// ==========================================
// DEPDEV IV-A BILLING FUNCTIONS
// ==========================================

export async function createDepdevIvaBilling(req, res) {
    try {
        const { code } = req.params
        const { templateId, dateRange } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID

        const now = new Date()
        const timestamp = `${now.getHours()}${now.getMinutes()}${now.getSeconds()}`
        const fileName = `${code.toUpperCase()}-IV-A-Billing-${dateRange.label}-${timestamp}.xlsm`

        const folder = await graphRequest('GET', `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}`)
        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${templateId}/copy`, {
            name: fileName,
            parentReference: { id: folder.data.id }
        }, { validateStatus: s => s === 202 })

        await new Promise(r => setTimeout(r, 5000))

        const children = await graphRequest('GET', `/sites/${SITE_ID}/drive/root:/BillingLetterDrafts/${code}:/children`)
        const excelFile = children.data.value.find(f => f.name === fileName)
        if (!excelFile) throw new Error('Copied Excel file not found')

        res.json({ documentId: excelFile.id, editUrl: excelFile.webUrl, fileName })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to create DepDev IV-A billing' })
    }
}

export async function setupDepdevIvaBilling(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { dateRange, month, year, billingPeriod, soaNo_JANITORIAL, soaNo_TRANSPORTATION, soaNo_TS_OVERTIME, acctAsst, bcuChief } = req.body

        const session = await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`, { persistChanges: true })
        const sessionId = session.data.id

        const jSheetName = `UMS ${month} ${billingPeriod}, ${year}`

        try {
            await graphBatchRequest([{
                id: 'rename-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets/{jBillingSheet}`,
                headers: { 'Content-Type': 'application/json' },
                body: { name: jSheetName }
            }], sessionId)
        } catch (e) {
            // ignore
        }

        const batch = [
            {
                id: 'date-1',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('${jSheetName}')/range(address='B4')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`for the period ${month} ${billingPeriod}, ${year}`]] }
            },
            {
                id: 'date-2',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV IV-A JANITORIAL')/range(address='B5')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`FOR THE PERIOD OF ${month.toUpperCase()} ${billingPeriod}, ${year}`]] }
            },
            {
                id: 'date-3',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV IV-A JANITORIAL')/range(address='G7')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_JANITORIAL}`]] }
            },
            {
                id: 'date-4',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV IV-A TRANSPORTATION')/range(address='B5')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`FOR THE PERIOD OF ${month.toUpperCase()} ${billingPeriod}, ${year}`]] }
            },
            {
                id: 'date-5',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV IV-A TRANSPORTATION')/range(address='G7')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_TRANSPORTATION}`]] }
            },
            {
                id: 'date-6',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV IV-A TS OVERTIME')/range(address='B5')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`FOR THE PERIOD OF ${month.toUpperCase()} ${billingPeriod}, ${year}`]] }
            },
            {
                id: 'date-7',
                method: 'PATCH',
                url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/worksheets('DEPDEV IV-A TS OVERTIME')/range(address='G7')`,
                headers: { 'Content-Type': 'application/json' },
                body: { values: [[`SOA NO. ${soaNo_TS_OVERTIME}`]] }
            },
        ]
        await graphBatchRequest(batch, sessionId)

        await replacePlaceholdersInWorksheets(fileId, sessionId, SITE_ID, {
            acctAsst: acctAsst.toUpperCase(),
            bcuChief: bcuChief.toUpperCase()
        })

        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`, { calculationType: 'Full' })
        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } })

        res.json({ message: 'DepDev IV-A billing setup complete' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to setup DepDev IV-A billing' })
    }
}

export async function getDepdevIvaTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const tRes = await graphRequest('GET', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('jBillingTable')/rows`)
        res.json({ billing: tRes.data.value.map(r => ({ index: r.index, values: r.values[0] })) })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to read DepDev IV-A billing tables' })
    }
}

export async function saveDepdevIvaTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { billingRows } = req.body

        const session = await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`, { persistChanges: true })
        const sessionId = session.data.id

        const FORMULA_INDICES = [0, 1, 2, 3, 4, 5, 6]

        function buildBatchRequests(rows, tableName, formulaIndices) {
            return rows.map(row => {
                const values = row.values.map((val, i) => formulaIndices.includes(i) ? null : val)
                return {
                    id: `${tableName}-${row.index}`,
                    method: 'PATCH',
                    url: `/sites/${SITE_ID}/drive/items/${fileId}/workbook/tables('${tableName}')/rows/itemAt(index=${row.index})`,
                    headers: { 'Content-Type': 'application/json' },
                    body: { values: [values] }
                }
            })
        }

        const batch = buildBatchRequests(billingRows, 'jBillingTable', FORMULA_INDICES)
        for (let i = 0; i < batch.length; i += 20) {
            const chunk = batch.slice(i, i + 20)
            await graphBatchRequest(chunk, sessionId)
        }

        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`, { calculationType: 'Full' })
        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } })

        res.json({ message: 'DepDev IV-A billing data saved successfully' })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: 'Failed to save DepDev IV-A billing data' })
    }
}




// ==========================================
// LIBI BILLING FUNCTIONS
// ==========================================

function libiColumnLetter(index) {
    let s = ''
    index += 1
    while (index > 0) {
        const m = (index - 1) % 26
        s = String.fromCharCode(65 + m) + s
        index = Math.floor((index - 1) / 26)
    }
    return s
}

function libiNormalizeHeader(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function libiParseTimeParts(value) {
    const text = String(value ?? '').trim()
    if (!text) return null
    const match = text.match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/)
    if (!match) return null
    return {
        hours: Number(match[1]),
        minutes: Number(match[2]),
        seconds: Number(match[3] ?? '0'),
    }
}

function libiTimePartsToMinutes(parts) {
    return parts.hours * 60 + parts.minutes + parts.seconds / 60
}

function libiParseTimeToExcelDays(value) {
    const parts = libiParseTimeParts(value)
    if (!parts) {
        if (String(value ?? '').trim() === '') return null
        throw new Error(`Invalid time format "${value}". Expected [h]:mm:ss or hh:mm.`)
    }
    return libiTimePartsToMinutes(parts) / 1440
}

function libiFormatHms(totalMinutes) {
    const totalSeconds = Math.max(0, Math.round(Number(totalMinutes || 0) * 60))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function libiMinutesToTimeString(minutesValue) {
    return libiFormatHms(Number(minutesValue || 0))
}

function libiExcelDaysToTimeString(days) {
    return libiFormatHms(Number(days || 0) * 24 * 60)
}

function libiDisplayRule(roleKey, fieldKey) {
    if (fieldKey === 'undertime') return { kind: 'minutes', label: 'Total undertime (minutes)', placeholder: '4:00:00 -> 240', storage: 'minutes', numberFormat: '_(* #,##0_);_(* (#,##0);_(* "-"??_);_(@_)' }
    if (roleKey === 'office' && ['regOt', 'restdOt', 'rotNd'].includes(fieldKey)) {
        return { kind: 'decimalHours30', label: 'Hours (30-min)', placeholder: '1:30:00 -> 1.5', storage: 'hours', numberFormat: '0.##' }
    }
    if (roleKey === 'driver' && ['regOt', 'restdOt', 'rotNd'].includes(fieldKey)) {
        return { kind: 'hmsMinute', label: '[hh]:mm:ss', placeholder: '0:00:00', storage: 'dayFraction', numberFormat: LIBI_TIME_FORMAT }
    }
    return { kind: 'hms', label: '[h]:mm:ss', placeholder: '0:00:00', storage: 'dayFraction', numberFormat: LIBI_TIME_FORMAT }
}

function libiNormalizeDecimalString(value) {
    const text = String(value ?? '').trim()
    if (!text) return ''
    const num = Number(text)
    if (!Number.isFinite(num)) return text
    return Number.isInteger(num) ? String(num) : String(Number(num.toFixed(4)))
}

function libiParseDisplayValue(value, roleKey, fieldKey) {
    const text = String(value ?? '').trim()
    if (!text) return null
    const rule = libiDisplayRule(roleKey, fieldKey)
    const parts = libiParseTimeParts(text)

    if (rule.kind === 'minutes') {
        if (parts) return String(Math.round(libiTimePartsToMinutes(parts)))
        if (/^\d+(\.\d+)?$/.test(text)) return String(Math.round(Number(text)))
        throw new Error(`Invalid undertime "${value}". Expected H:MM:SS or minutes.`)
    }

    if (rule.kind === 'decimalHours30') {
        let hours = null
        if (parts) hours = libiTimePartsToMinutes(parts) / 60
        else if (/^\d+(\.\d+)?$/.test(text)) hours = Number(text)
        if (hours === null || !Number.isFinite(hours) || hours < 0) {
            throw new Error(`Invalid overtime "${value}". Expected H:MM:SS or decimal hours.`)
        }
        const floored = Math.floor((hours * 60) / 30) * 30 / 60
        return libiNormalizeDecimalString(floored)
    }

    if (rule.kind === 'hmsMinute') {
        if (parts) return libiFormatHms(Math.floor(libiTimePartsToMinutes(parts)))
        if (/^\d+(\.\d+)?$/.test(text)) return libiFormatHms(Math.floor(Number(text) * 60))
        throw new Error(`Invalid overtime "${value}". Expected H:MM:SS.`)
    }

    if (parts) return libiFormatHms(libiTimePartsToMinutes(parts))
    if (/^\d+(\.\d+)?$/.test(text)) return libiFormatHms(Number(text) * 60)
    throw new Error(`Invalid time "${value}". Expected H:MM:SS.`)
}

function libiStorageToDisplay(rawValue, semantic, roleKey, fieldKey) {
    if (rawValue === '' || rawValue === null || rawValue === undefined) return ''
    const numeric = Number(rawValue)
    if (!Number.isFinite(numeric)) return String(rawValue ?? '')
    const rule = libiDisplayRule(roleKey, fieldKey)
    const detected = semantic === 'dayFraction' ? 'dayFraction' : 'minutes'
    const minutes = detected === 'dayFraction' ? numeric * 24 * 60 : numeric

    if (rule.kind === 'minutes') return String(Math.round(minutes))
    if (rule.kind === 'decimalHours30') return libiNormalizeDecimalString(Math.floor(minutes / 30) * 30 / 60)
    if (rule.kind === 'hmsMinute') return libiFormatHms(Math.floor(minutes))
    return libiFormatHms(minutes)
}

function libiDisplayToStorage(displayValue, roleKey, fieldKey) {
    const canonical = libiParseDisplayValue(displayValue, roleKey, fieldKey)
    if (canonical === null) return null
    const rule = libiDisplayRule(roleKey, fieldKey)
    let minutes = 0
    if (rule.kind === 'minutes') minutes = Number(canonical)
    else if (rule.kind === 'decimalHours30') minutes = Number(canonical) * 60
    else minutes = libiTimePartsToMinutes(libiParseTimeParts(canonical))

    if (rule.storage === 'minutes') return Math.round(minutes)
    if (rule.storage === 'hours') return Number((minutes / 60).toFixed(6))
    return minutes / 1440
}

function libiPeriodForMonth(year, month) {
    const dt = new Date(Date.UTC(year, month - 1, 1))
    const monthName = dt.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    const prev = new Date(Date.UTC(year, month - 2, 1))
    const prevMonthName = prev.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    const prevYear = prev.getUTCFullYear()
    return {
        month,
        year,
        monthName,
        shortMonth: dt.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
        label: `${prevMonthName} 26 - ${monthName} 25, ${year}`,
        billingPeriodText: `FOR THE PERIOD OF ${prevMonthName} 26 - ${monthName} 25, ${year}`,
        prevMonthName,
        prevYear,
    }
}

function libiSoaNo(year, month, roleKey) {
    const mm = String(month).padStart(2, '0')
    if (roleKey === 'driver') return `LIB-MSS-${year}-${mm}-25-2`
    if (roleKey === 'office') return `LIB-MSS-${year}-${mm}-25-1`
    return `LIB-MSS-${year}-${mm}-25`
}

function libiPayrollPeriods(year, month) {
    const dt = new Date(Date.UTC(year, month - 1, 1))
    const monthName = dt.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    const prev = new Date(Date.UTC(year, month - 2, 1))
    const prevMonthName = prev.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    const prevYear = prev.getUTCFullYear()
    return {
        first: `${prevMonthName} 26 - ${monthName} 10, ${year}`,
        second: `${monthName} 11-25, ${year}`,
    }
}

function libiSheetName(shortMonth, roleKey) {
    const role = LIBI_SHEET_ROLES[roleKey]
    return `${shortMonth}${role.nameSuffix}`
}

function libiRoleForSheetName(name) {
    const normalized = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')
    if (normalized.includes('office staff')) return 'office'
    if (normalized.endsWith('driver') || normalized.includes(' driver')) return 'driver'
    return null
}

function libiSheetMonth(name) {
    const m = String(name || '').trim().match(/^([A-Za-z]{3})/)
    return m ? m[1].toLower() : ''
}

async function libiFindItemByName(siteId, folderPath, name) {
    const res = await graphRequest('GET', `/sites/${siteId}/drive/root:/${folderPath}:/children`)
    return res.data.value.find(item => item.name === name)
}

async function libiGetOrCreateFolder(siteId, folderPath) {
    try {
        const res = await graphRequest('GET', `/sites/${siteId}/drive/root:/${folderPath}`)
        return res.data
    } catch (err) {
        if (err?.response?.status !== 404) throw err
        const parts = folderPath.split('/').filter(Boolean)
        let parentId = null
        let currentPath = ''
        for (const part of parts) {
            currentPath += `/${part}`
            try {
                const existing = await graphRequest('GET', `/sites/${siteId}/drive/root:${currentPath}`)
                parentId = existing.data.id
            } catch (innerErr) {
                if (innerErr?.response?.status !== 404) throw innerErr
                const parent = parentId
                    ? await graphRequest('GET', `/sites/${siteId}/drive/items/${parentId}`)
                    : await graphRequest('GET', `/sites/${siteId}/drive/root`)
                const created = await graphRequest('POST', `/sites/${siteId}/drive/items/${parent.data.id}/children`, {
                    name: part,
                    folder: {},
                    '@microsoft.graph.conflictBehavior': 'fail',
                })
                parentId = created.data.id
            }
        }
        const finalRes = await graphRequest('GET', `/sites/${siteId}/drive/root:/${folderPath}`)
        return finalRes.data
    }
}

async function libiCopyWorkbookFile(siteId, sourceItemId, destFolderId, fileName) {
    await graphRequest('POST', `/sites/${siteId}/drive/items/${sourceItemId}/copy`, {
        name: fileName,
        parentReference: { id: destFolderId },
    }, { validateStatus: s => s === 202 })

    for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 1500))
        const children = await graphRequest('GET', `/sites/${siteId}/drive/items/${destFolderId}/children`)
        const found = children.data.value.find(f => f.name === fileName)
        if (found) return found
    }
    throw new Error(`Copied workbook ${fileName} not found`)
}

async function libiListWorksheets(siteId, fileId, sessionId) {
    const res = await graphRequest('GET', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets`, null, {
        headers: sessionId ? { 'workbook-session-id': sessionId } : {},
    })
    return res.data.value || []
}

async function libiGetUsedRange(siteId, fileId, sheetName, sessionId) {
    return graphRequest('GET', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')/usedRange(valuesOnly=false)`, null, {
        headers: sessionId ? { 'workbook-session-id': sessionId } : {},
    })
}

async function libiGetRange(siteId, fileId, sheetName, address, select, sessionId) {
    const suffix = select ? `?$select=${select}` : ''
    return graphRequest(
        'GET',
        `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')/range(address='${address}')${suffix}`,
        null,
        { headers: sessionId ? { 'workbook-session-id': sessionId } : {} }
    )
}

async function libiPatchRange(siteId, fileId, sheetName, address, body, sessionId) {
    return graphRequest(
        'PATCH',
        `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')/range(address='${address}')`,
        body,
        { headers: sessionId ? { 'workbook-session-id': sessionId } : {} }
    )
}

async function libiManualCopyWorksheet(siteId, fileId, sourceSheetName, newSheetName, sessionId) {
    const headers = sessionId ? { 'workbook-session-id': sessionId } : {}
    const addRes = await graphRequest('POST', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets/add`, { name: newSheetName }, { headers })
    const used = await libiGetUsedRange(siteId, fileId, sourceSheetName, sessionId)
    const address = String(used.data.address || '').split('!')[1]
    if (!address) return addRes.data

    const rowCount = used.data.rowCount || 0
    const colCount = used.data.columnCount || 0
    const rowStart = (used.data.rowIndex || 0) + 1
    const colStart = (used.data.columnIndex || 0) + 1
    const chunkRows = 20

    for (let r = 0; r < rowCount; r += chunkRows) {
        const rows = Math.min(chunkRows, rowCount - r)
        const startRow = rowStart + r
        const endRow = startRow + rows - 1
        const startCol = libiColumnLetter(colStart - 1)
        const endCol = libiColumnLetter(colStart + colCount - 2)
        const chunkAddress = `${startCol}${startRow}:${endCol}${endRow}`
        const chunk = await libiGetRange(siteId, fileId, sourceSheetName, chunkAddress, 'values,formulas,numberFormat', sessionId)
        await libiPatchRange(siteId, fileId, newSheetName, chunkAddress, {
            values: chunk.data.values,
            formulas: chunk.data.formulas,
            numberFormat: chunk.data.numberFormat,
        }, sessionId)
    }

    for (let c = 0; c < colCount; c++) {
        const colLetter = libiColumnLetter(colStart - 1 + c)
        const colAddress = `${colLetter}:${colLetter}`
        try {
            const srcFormat = await graphRequest('GET', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sourceSheetName)}')/range(address='${colAddress}')/format?$select=columnWidth`, null, { headers })
            const columnWidth = srcFormat.data?.columnWidth
            if (typeof columnWidth === 'number') {
                await graphRequest('PATCH', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(newSheetName)}')/range(address='${colAddress}')/format`, { columnWidth }, { headers })
            }
        } catch { /* best effort */ }
    }

    for (let r = 0; r < rowCount; r++) {
        const rowNumber = rowStart + r
        const rowAddress = `${rowNumber}:${rowNumber}`
        try {
            const srcFormat = await graphRequest('GET', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sourceSheetName)}')/range(address='${rowAddress}')/format?$select=rowHeight`, null, { headers })
            const rowHeight = srcFormat.data?.rowHeight
            if (typeof rowHeight === 'number') {
                await graphRequest('PATCH', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(newSheetName)}')/range(address='${rowAddress}')/format`, { rowHeight }, { headers })
            }
        } catch { /* best effort */ }
    }

    // shortcut: manual copy preserves values/formulas/number formats and column/row sizes; cell-level fills/fonts/borders/merges may differ from template.
    return addRes.data
}

async function libiCopyWorksheetViaOfficeScript(siteId, fileId, sourceSheetName, newSheetName) {
    const webhookUrl = process.env.LIBI_COPY_WORKSHEET_WEBHOOK_URL
    if (!webhookUrl) return null

    const res = await axios.post(webhookUrl, {
        siteId,
        fileId,
        sourceSheetName,
        newSheetName,
    }, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 120000,
        validateStatus: () => true,
    })

    if (res.status < 200 || res.status >= 300) {
        const detail = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
        throw new Error(`LIBI Office Script copy failed (${res.status}): ${detail}`)
    }
    return res.data
}

async function libiCopyWorksheet(siteId, fileId, sourceSheetName, newSheetName, sessionId) {
    const headers = sessionId ? { 'workbook-session-id': sessionId } : {}
    const source = encodeURIComponent(sourceSheetName)
    const body = { name: newSheetName }
    const paths = [
        `https://graph.microsoft.com/v1.0/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${source}')/copy`,
        `https://graph.microsoft.com/beta/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${source}')/copy`,
    ]

    let lastErr
    for (const path of paths) {
        try {
            const res = await graphRequest('POST', path, body, { headers })
            return res.data
        } catch (err) {
            lastErr = err
            const status = err?.response?.status
            const message = err?.response?.data?.error?.message || ''
            if (status === 400 || status === 404 || /segment 'copy'/i.test(message) || /not found/i.test(message)) {
                continue
            }
            throw err
        }
    }

    try {
        const scriptResult = await libiCopyWorksheetViaOfficeScript(siteId, fileId, sourceSheetName, newSheetName)
        if (scriptResult) return scriptResult
    } catch (err) {
        console.error('[LIBI] Office Script worksheet copy failed:', err?.message || err)
        throw err
    }

    console.warn('[LIBI] worksheet copy endpoint unavailable, falling back to manual copy:', lastErr?.response?.data?.error?.message || lastErr?.message)
    return libiManualCopyWorksheet(siteId, fileId, sourceSheetName, newSheetName, sessionId)
}

async function libiClearWorksheetInputs(siteId, fileId, sheetName, roleKey, sessionId) {
    const role = LIBI_SHEET_ROLES[roleKey]
    if (role?.soaAddress) {
        await libiPatchRange(siteId, fileId, sheetName, role.soaAddress, { values: [[null]] }, sessionId)
    }

    const usedRes = await libiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const used = usedRes.data
    const formulas = used.formulas || []
    const values = used.values || []
    const rowIndex = used.rowIndex || 0
    const colIndex = used.columnIndex || 0
    const headerRowIdx = (role?.headerRow || 7) - 1 - rowIndex
    if (headerRowIdx < 0 || headerRowIdx >= formulas.length) return

    const headerRow = formulas[headerRowIdx] || []
    const headerValues = values[headerRowIdx] || []
    const fieldColumns = []
    for (let c = 0; c < Math.max(headerRow.length, headerValues.length); c++) {
        const key = libiDetectFieldKey(headerRow[c] ?? headerValues[c])
        if (key && !fieldColumns.includes(c)) fieldColumns.push(c)
    }
    if (fieldColumns.length === 0) return

    // LIBI 4-row block: rows 1/3 are formatted/formula rows; rows 2/4 are user-input rows.
    // Clear only non-formula cells in managed input columns so row 2/4 start blank on generation.
    const addresses = []
    for (let r = headerRowIdx + 1; r < formulas.length; r++) {
        const rowFormulas = formulas[r] || []
        for (const col of fieldColumns) {
            const formula = rowFormulas[col]
            if (typeof formula === 'string' && formula.startsWith('=')) continue
            addresses.push(`${libiColumnLetter(colIndex + col)}${rowIndex + r + 1}`)
        }
    }

    const unique = [...new Set(addresses)]
    for (let i = 0; i < unique.length; i += 20) {
        const chunk = unique.slice(i, i + 20)
        const requests = chunk.map((address, idx) => ({
            id: `clear-${i + idx}`,
            method: 'PATCH',
            url: `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')/range(address='${address}')`,
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[null]] },
        }))
        await graphBatchRequest(requests, sessionId)
    }
}

async function libiUpdatePayrollPeriods(siteId, fileId, sheetName, roleKey, year, month, sessionId) {
    const usedRes = await libiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const used = usedRes.data
    const values = used.values || []
    const formulas = used.formulas || []
    const rowIndex = used.rowIndex || 0
    const colIndex = used.columnIndex || 0
    const role = LIBI_SHEET_ROLES[roleKey]
    const headerRowNumber = role?.headerRow || 7
    const headerRowIdx = headerRowNumber - 1 - rowIndex
    if (headerRowIdx < 0 || headerRowIdx >= values.length) return

    const headerRow = formulas[headerRowIdx] || values[headerRowIdx] || []
    const headerValues = values[headerRowIdx] || []
    let ppCol = libiDetectPayrollPeriodColumn(headerRow, headerValues)
    const nameCol = libiDetectNameColumn(headerRow, headerValues) ?? 2
    if (ppCol === null) {
        const fallback = values[headerRowIdx + 1] || []
        const c4 = String(fallback[4] ?? '').trim()
        const c3 = String(fallback[3] ?? '').trim()
        if (c4 && !/^\d+(\.\d+)?$/.test(c4)) ppCol = 4
        else if (c3 && !/^\d+(\.\d+)?$/.test(c3)) ppCol = 3
        else ppCol = 4
    }

    const periods = libiPayrollPeriods(year, month)
    const updates = []
    const seen = new Set()
    let slot = 0 // assign 26-10,11-25,26-10,11-25... in document order for 4-row employee blocks
    let lastPayrollRow = -10

    for (let r = headerRowIdx + 1; r < values.length; r++) {
        const row = values[r] || []
        const fRow = formulas[r] || []
        const name = String(row[nameCol] ?? row[2] ?? row[1] ?? '').trim()
        const isNamedPayrollRow = !!name && !/^name$/i.test(name) && !/^total/i.test(name)

        const raw = row[ppCol]
        const ppText = String(raw ?? '').replace(/\s+/g, ' ').trim()
        const classified = libiClassifyPayrollPeriod(ppText)
        const looksLikePayrollRow = classified !== null || /\b\d{1,2}\s*-\s*\d{1,2}\b/.test(ppText)
        if (!looksLikePayrollRow) continue
        // Period 2 formatted row may be nameless; accept only the immediate second block row.
        if (!isNamedPayrollRow && r !== lastPayrollRow + 2) continue
        if (typeof fRow[ppCol] === 'string' && fRow[ppCol].startsWith('=')) continue

        const address = `${libiColumnLetter(colIndex + ppCol)}${rowIndex + r + 1}`
        if (seen.has(address)) continue
        seen.add(address)

        const desired = slot % 2 === 0 ? periods.first : periods.second
        slot += 1
        lastPayrollRow = r
        if (ppText === desired) continue
        updates.push({ address, value: desired })
    }

    for (let i = 0; i < updates.length; i += 20) {
        const chunk = updates.slice(i, i + 20)
        const requests = chunk.map((u, idx) => ({
            id: `pp-${i + idx}`,
            method: 'PATCH',
            url: `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')/range(address='${u.address}')`,
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[u.value]] },
        }))
        await graphBatchRequest(requests, sessionId)
    }
}

async function libiMoveWorksheetToEnd(siteId, fileId, sheetName, sessionId) {
    const headers = sessionId ? { 'workbook-session-id': sessionId } : {}
    const worksheets = await libiListWorksheets(siteId, fileId, sessionId)
    const idx = worksheets.findIndex(w => w.name.toLowerCase() === String(sheetName).toLowerCase())
    if (idx === -1) return
    const endPosition = Math.max(worksheets.length - 1, 0)
    if (idx === endPosition) return
    await graphRequest(
        'PATCH',
        `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')`,
        { position: endPosition },
        { headers, validateStatus: s => s >= 200 && s < 300 || s === 404 }
    )
}

async function libiDeleteWorksheet(siteId, fileId, sheetName, sessionId) {
    return graphRequest('DELETE', `/sites/${siteId}/drive/items/${fileId}/workbook/worksheets('${encodeURIComponent(sheetName)}')`, null, {
        headers: sessionId ? { 'workbook-session-id': sessionId } : {},
        validateStatus: s => s >= 200 && s < 300 || s === 404,
    })
}

function libiDetectFieldKey(header) {
    const h = libiNormalizeHeader(header)
    for (const field of LIBI_INPUT_FIELDS) {
        if (field.headerIncludes.some(token => h.includes(token))) return field.key
    }
    return null
}

function libiDetectPayrollPeriodColumn(headerRow, headerValues) {
    for (let c = 0; c < Math.max(headerRow?.length || 0, headerValues?.length || 0); c++) {
        const h = libiNormalizeHeader(headerRow?.[c] ?? headerValues?.[c])
        if (h.includes('payroll period') || (h.includes('payroll') && h.includes('period'))) return c
    }
    return null
}

function libiDetectNameColumn(headerRow, headerValues) {
    for (let c = 0; c < Math.max(headerRow?.length || 0, headerValues?.length || 0); c++) {
        const h = libiNormalizeHeader(headerRow?.[c] ?? headerValues?.[c])
        if (h === 'name' || h === 'employee name' || h === 'employee' || h.includes('employee name')) return c
    }
    return null
}

function libiDetectPositionColumn(headerRow, headerValues) {
    for (let c = 0; c < Math.max(headerRow?.length || 0, headerValues?.length || 0); c++) {
        const h = libiNormalizeHeader(headerRow?.[c] ?? headerValues?.[c])
        if (h === 'position' || h === 'designation' || h === 'job title' || h.includes('position')) return c
    }
    return null
}

function libiClassifyPayrollPeriod(value) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim()
    if (!text) return null
    if (/\b26\b/.test(text) && /\b10\b/.test(text)) return 'first'
    if (/\b11\b/.test(text) && /\b25\b/.test(text)) return 'second'
    return null
}

async function libiInspectWorksheet(siteId, fileId, sheetName, sessionId) {
    const usedRes = await libiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const used = usedRes.data
    const address = String(used.address || '').split('!')[1]
    const formulas = used.formulas || []
    const values = used.values || []
    const numberFormats = used.numberFormat || []
    const rowIndex = used.rowIndex || 0
    const colIndex = used.columnIndex || 0

    const roleKey = libiRoleForSheetName(sheetName)
    const role = roleKey ? LIBI_SHEET_ROLES[roleKey] : null
    const headerRowNumber = role?.headerRow || 7
    const headerRowIdx = headerRowNumber - 1 - rowIndex
    const headerRow = formulas[headerRowIdx] || values[headerRowIdx] || []
    const headerValues = values[headerRowIdx] || []

    const fieldColumns = {}
    for (let c = 0; c < Math.max(headerRow.length, headerValues.length); c++) {
        const key = libiDetectFieldKey(headerRow[c] ?? headerValues[c])
        if (key && fieldColumns[key] === undefined) fieldColumns[key] = c
    }
    const payrollPeriodCol = libiDetectPayrollPeriodColumn(headerRow, headerValues)
    const nameCol = libiDetectNameColumn(headerRow, headerValues) ?? 2
    const positionCol = libiDetectPositionColumn(headerRow, headerValues) ?? (nameCol === 2 ? 3 : 1)

    const rows = []
    let lastPairRow = -10
    let lastPairName = ''
    let lastPairPosition = ''
    for (let r = 0; r < formulas.length; r++) {
        const excelRow = rowIndex + r + 1
        const rowValues = values[r] || []
        const rowFormulas = formulas[r] || []
        const rawName = String(rowValues[nameCol] ?? rowValues[2] ?? rowValues[1] ?? '').trim()
        const rawPosition = String(rowValues[positionCol] ?? rowValues[3] ?? rowValues[2] ?? '').trim()

        const inputs = {}
        let hasInput = false
        // LIBI 4-row block: row 1/3 formatted (formulas), row 2/4 user input (non-formula).
        for (const field of LIBI_INPUT_FIELDS) {
            const col = fieldColumns[field.key]
            if (col === undefined) continue
            const below = r + 1
            if (below >= formulas.length) continue
            const amountFormula = rowFormulas[col]
            const inputFormula = formulas[below]?.[col]
            const isAmountFormula = typeof amountFormula === 'string' && amountFormula.startsWith('=')
            const isInputCell = !((typeof inputFormula === 'string') && inputFormula.startsWith('='))
            if (!isAmountFormula || !isInputCell) continue
            const inputAddress = `${libiColumnLetter(colIndex + col)}${rowIndex + below + 1}`
            const raw = values[below]?.[col]
            const nf = numberFormats[below]?.[col]
            const amountFormulaText = typeof amountFormula === 'string' ? amountFormula : ''
            const isDayFraction = /\*\s*24\b|\*\s*\(\s*[^)]*\*?\s*24/.test(amountFormulaText)
            const semantic = isDayFraction ? 'dayFraction' : 'minutes'
            const displayRule = libiDisplayRule(roleKey, field.key)
            inputs[field.key] = {
                address: inputAddress,
                value: libiStorageToDisplay(raw, semantic, roleKey, field.key),
                rawValue: raw,
                numberFormat: nf,
                amountRow: excelRow,
                amountAddress: `${libiColumnLetter(colIndex + col)}${excelRow}`,
                semantic,
                displayKind: displayRule.kind,
            }
            hasInput = true
        }
        if (!hasInput) continue

        let name = rawName
        let position = rawPosition
        if (!name || /^name$/i.test(name) || /^total/i.test(name)) {
            // Period 2 formatted row may be nameless; inherit only the immediate second block row.
            if (r === lastPairRow + 2 && lastPairName) {
                name = lastPairName
                if (!position) position = lastPairPosition
            } else {
                continue
            }
        }

        const payrollPeriodValue = payrollPeriodCol !== null
            ? rowValues[payrollPeriodCol]
            : (rowValues[4] ?? rowValues[3])
        rows.push({
            row: excelRow,
            name,
            position,
            payrollPeriod: String(payrollPeriodValue ?? '').trim(),
            inputs,
        })
        lastPairRow = r
        lastPairName = name
        lastPairPosition = position
    }

    let soa = null
    let billingPeriod = null
    if (role) {
        const meta = await libiGetRange(siteId, fileId, sheetName, `${role.billingPeriodAddress}:${role.soaAddress}`, 'values,formulas,numberFormat', sessionId)
        const flat = (meta.data.values || []).flat()
        billingPeriod = String(meta.data.values?.[0]?.[0] ?? '').trim()
        soa = String(meta.data.values?.[meta.data.values.length - 1]?.[meta.data.values[0].length - 1] ?? '').trim()
        // Fallback direct read
        const bp = await libiGetRange(siteId, fileId, sheetName, role.billingPeriodAddress, 'values', sessionId)
        const sn = await libiGetRange(siteId, fileId, sheetName, role.soaAddress, 'values', sessionId)
        billingPeriod = String(bp.data.values?.[0]?.[0] ?? billingPeriod).trim()
        soa = String(sn.data.values?.[0]?.[0] ?? soa).trim()
    }

    return {
        name: sheetName,
        role: roleKey,
        address,
        headerRow: headerRowNumber,
        billingPeriod,
        soa,
        rows,
        fieldColumns: Object.fromEntries(Object.entries(fieldColumns).map(([k, v]) => [k, libiColumnLetter(colIndex + v)])),
    }
}

function libiColumnIndex(letter) {
    const text = String(letter || '').trim().toUpperCase()
    let result = 0
    for (let i = 0; i < text.length; i++) {
        result = result * 26 + (text.charCodeAt(i) - 64)
    }
    return result - 1
}

async function libiGetAmountTotal(siteId, fileId, sheetName, sessionId, amountColumnLetter) {
    const usedRes = await libiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const values = usedRes.data?.values || []
    const colIndex = Number(usedRes.data?.columnIndex || 0)
    const amountCol = libiColumnIndex(amountColumnLetter) - colIndex

    const numericCandidates = []
    let totalRowAmount = null
    for (let r = 0; r < values.length; r++) {
        const row = values[r] || []
        const rowHasTotal = row.some(cell => /total/i.test(String(cell ?? '')))
        const amountValue = amountCol >= 0 && amountCol < row.length ? row[amountCol] : null
        if (typeof amountValue === 'number' && Number.isFinite(amountValue)) {
            numericCandidates.push(amountValue)
            if (rowHasTotal) totalRowAmount = amountValue
        } else if (amountCol < 0) {
            // Fallback for sheets whose used range starts after the configured amount column.
            const numericCells = row.filter(cell => typeof cell === 'number' && Number.isFinite(cell))
            if (numericCells.length && rowHasTotal) {
                totalRowAmount = numericCells[numericCells.length - 1]
            }
        }
    }

    if (totalRowAmount !== null) return totalRowAmount
    if (numericCandidates.length) return numericCandidates[numericCandidates.length - 1]
    throw new Error(`Amount total not found in ${sheetName}`)
}

function libiNumberToWords(amount) {
    const value = Number(amount)
    if (!Number.isFinite(value)) throw new Error('Invalid amount for words conversion')

    const negative = value < 0
    const absolute = Math.abs(value)
    const pesos = Math.floor(absolute + 1e-9)
    const centavos = Math.round((absolute - pesos) * 100)

    const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine']
    const teens = ['Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
    const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
    const scales = ['', 'Thousand', 'Million', 'Billion', 'Trillion']

    const convertHundreds = (n) => {
        const parts = []
        const hundreds = Math.floor(n / 100)
        const remainder = n % 100
        if (hundreds) parts.push(`${ones[hundreds]} Hundred`)
        if (remainder >= 20) {
            const ten = Math.floor(remainder / 10)
            const one = remainder % 10
            parts.push(tens[ten] + (one ? `-${ones[one]}` : ''))
        } else if (remainder >= 10) {
            parts.push(teens[remainder - 10])
        } else if (remainder > 0) {
            parts.push(ones[remainder])
        }
        return parts.join(' ')
    }

    const convertInteger = (n) => {
        if (n === 0) return 'Zero'
        const groups = []
        let remaining = n
        while (remaining > 0) {
            groups.push(remaining % 1000)
            remaining = Math.floor(remaining / 1000)
        }
        const words = []
        for (let i = groups.length - 1; i >= 0; i--) {
            if (groups[i] === 0) continue
            const groupWords = convertHundreds(groups[i])
            if (i > 0) words.push(`${groupWords} ${scales[i]}`.trim())
            else words.push(groupWords)
        }
        return words.join(' ').trim()
    }

    const pesoWords = convertInteger(pesos)
    const centavoText = String(centavos).padStart(2, '0')
    const result = `${pesoWords} Pesos and ${centavoText}/100`
    return negative ? `Negative ${result}` : result
}

async function libiResolveYearWorkbook(siteId, year, month) {
    const templatesFolder = 'Templates/libi'
    const draftsFolder = 'BillingLetterDrafts/libi'
    await libiGetOrCreateFolder(siteId, templatesFolder)
    await libiGetOrCreateFolder(siteId, draftsFolder)

    const templateName = LIBI_TEMPLATES.billing(year)
    let template = await libiFindItemByName(siteId, templatesFolder, templateName)

    if (!template && month === 1) {
        const prevYear = year - 1
        const prevName = LIBI_TEMPLATES.billing(prevYear)
        const prev = await libiFindItemByName(siteId, templatesFolder, prevName)
        if (!prev) throw new Error(`Previous year LIBI template ${prevName} not found`)

        const drafts = await libiGetOrCreateFolder(siteId, draftsFolder)
        const archiveName = LIBI_DRAFTS.previousYearArchive(prevYear)
        const existingArchive = await libiFindItemByName(siteId, draftsFolder, archiveName)
        if (!existingArchive) {
            await libiCopyWorkbookFile(siteId, prev.id, drafts.id, archiveName)
        }

        const templates = await libiGetOrCreateFolder(siteId, templatesFolder)
        template = await libiCopyWorkbookFile(siteId, prev.id, templates.id, templateName)

        const session = await graphRequest('POST', `/sites/${siteId}/drive/items/${template.id}/workbook/createSession`, { persistChanges: true })
        const sessionId = session.data.id
        try {
            const worksheets = await libiListWorksheets(siteId, template.id, sessionId)
            const visible = worksheets.filter(w => w.visibility === 'Visible')
            const rightmost = visible.slice(-2)
            if (rightmost.length < 2) throw new Error('LIBI template must contain at least two worksheets')
            const copies = []
            for (const ws of rightmost) {
                const role = libiRoleForSheetName(ws.name)
                if (!role) throw new Error(`Cannot determine LIBI role for worksheet ${ws.name}`)
                const name = libiSheetName('Jan', role)
                await libiCopyWorksheet(siteId, template.id, ws.name, name, sessionId)
                await libiClearWorksheetInputs(siteId, template.id, name, role, sessionId)
                await libiMoveWorksheetToEnd(siteId, template.id, name, sessionId)
                await libiPatchRange(siteId, template.id, name, LIBI_SHEET_ROLES[role].billingPeriodAddress, { values: [[libiPeriodForMonth(year, 1).billingPeriodText]] }, sessionId)
                await libiPatchRange(siteId, template.id, name, LIBI_SHEET_ROLES[role].soaAddress, { values: [[libiSoaNo(year, 1, role)]] }, sessionId)
                await libiUpdatePayrollPeriods(siteId, template.id, name, role, year, 1, sessionId)
                copies.push(name)
            }
            for (const ws of visible) {
                await libiDeleteWorksheet(siteId, template.id, ws.name, sessionId)
            }
            await graphRequest('POST', `/sites/${siteId}/drive/items/${template.id}/workbook/application/calculate`, { calculationType: 'Full' }, { headers: { 'workbook-session-id': sessionId } })
        } finally {
            await graphRequest('POST', `/sites/${siteId}/drive/items/${template.id}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }
    }

    if (!template) throw new Error(`LIBI template ${templateName} not found in Templates/libi`)
    return template
}

async function libiEnsureMonthWorksheets(siteId, fileId, year, month) {
    const period = libiPeriodForMonth(year, month)
    const session = await graphRequest('POST', `/sites/${siteId}/drive/items/${fileId}/workbook/createSession`, { persistChanges: true })
    const sessionId = session.data.id
    try {
        const worksheets = await libiListWorksheets(siteId, fileId, sessionId)
        const visible = worksheets.filter(w => w.visibility === 'Visible')
        const rightmost = visible.slice(-2)
        if (rightmost.length < 2) throw new Error('LIBI workbook must contain at least two worksheets')

        const created = {}
        for (const ws of rightmost) {
            const role = libiRoleForSheetName(ws.name)
            if (!role) throw new Error(`Cannot determine LIBI role for worksheet ${ws.name}`)
            const targetName = libiSheetName(period.shortMonth, role)
            const exists = visible.find(v => v.name.toLowerCase() === targetName.toLowerCase())
            if (!exists) {
                await libiCopyWorksheet(siteId, fileId, ws.name, targetName, sessionId)
                await libiClearWorksheetInputs(siteId, fileId, targetName, role, sessionId)
                await libiMoveWorksheetToEnd(siteId, fileId, targetName, sessionId)
            }
            created[role] = targetName
        }

        for (const roleKey of Object.keys(LIBI_SHEET_ROLES)) {
            const sheetName = created[roleKey]
            const role = LIBI_SHEET_ROLES[roleKey]
            await libiPatchRange(siteId, fileId, sheetName, role.billingPeriodAddress, { values: [[period.billingPeriodText]] }, sessionId)
            await libiPatchRange(siteId, fileId, sheetName, role.soaAddress, { values: [[libiSoaNo(year, month, roleKey)]] }, sessionId)
            await libiUpdatePayrollPeriods(siteId, fileId, sheetName, roleKey, year, month, sessionId)
        }

        await graphRequest('POST', `/sites/${siteId}/drive/items/${fileId}/workbook/application/calculate`, { calculationType: 'Full' }, { headers: { 'workbook-session-id': sessionId } })
        return { period, sheets: created }
    } finally {
        await graphRequest('POST', `/sites/${siteId}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
    }
}




// ==========================================
// LIBI BILLING ROUTE HANDLERS
// ==========================================

export async function createLibiBilling(req, res) {
    try {
        const { year, month } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const y = Number(year)
        const m = Number(month)
        if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
            return res.status(400).json({ message: 'Invalid year or month' })
        }

        const workbook = await libiResolveYearWorkbook(SITE_ID, y, m)
        const result = await libiEnsureMonthWorksheets(SITE_ID, workbook.id, y, m)

        res.json({
            documentId: workbook.id,
            editUrl: workbook.webUrl,
            fileName: workbook.name,
            period: result.period,
            sheets: result.sheets,
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to create LIBI billing' })
    }
}

export async function getLibiTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const year = Number(req.query.year)
        const month = Number(req.query.month)
        if (!Number.isInteger(year) || !Number.isInteger(month)) {
            return res.status(400).json({ message: 'year and month query parameters are required' })
        }

        const period = libiPeriodForMonth(year, month)
        const session = await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`, { persistChanges: false })
        const sessionId = session.data.id
        try {
            const worksheets = await libiListWorksheets(SITE_ID, fileId, sessionId)
            const visible = worksheets.filter(w => w.visibility === 'Visible')
            const result = {}
            for (const roleKey of Object.keys(LIBI_SHEET_ROLES)) {
                const expectedName = libiSheetName(period.shortMonth, roleKey)
                const sheet = visible.find(w => w.name.toLowerCase() === expectedName.toLowerCase())
                    || visible.slice().reverse().find(w => libiRoleForSheetName(w.name) === roleKey)
                if (!sheet) continue
                result[roleKey] = await libiInspectWorksheet(SITE_ID, fileId, sheet.name, sessionId)
            }
            res.json({ fileId, period, sheets: result })
        } finally {
            await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to read LIBI billing tables' })
    }
}

export async function saveLibiTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { year, month, sheets } = req.body
        const y = Number(year)
        const m = Number(month)
        if (!Number.isInteger(y) || !Number.isInteger(m) || !sheets || typeof sheets !== 'object') {
            return res.status(400).json({ message: 'Invalid LIBI save payload' })
        }

        const context = await libiEnsureMonthWorksheets(SITE_ID, fileId, y, m)
        const session = await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`, { persistChanges: true })
        const sessionId = session.data.id
        try {
            for (const roleKey of Object.keys(LIBI_SHEET_ROLES)) {
                const sheetPayload = sheets[roleKey]
                if (!sheetPayload) continue
                const sheetName = context.sheets[roleKey] || libiSheetName(context.period.shortMonth, roleKey)
                const role = LIBI_SHEET_ROLES[roleKey]

                if (sheetPayload.soa !== undefined) {
                    await libiPatchRange(SITE_ID, fileId, sheetName, role.soaAddress, { values: [[String(sheetPayload.soa)]] }, sessionId)
                }
                if (sheetPayload.billingPeriod !== undefined) {
                    await libiPatchRange(SITE_ID, fileId, sheetName, role.billingPeriodAddress, { values: [[String(sheetPayload.billingPeriod)]] }, sessionId)
                }

                const rows = Array.isArray(sheetPayload.rows) ? sheetPayload.rows : []
                for (const row of rows) {
                    const inputs = row.inputs || {}
                    for (const field of LIBI_INPUT_FIELDS) {
                        const cell = inputs[field.key]
                        if (!cell?.address) continue
                        const rawValue = cell.value
                        let value = null
                        const rule = libiDisplayRule(roleKey, field.key)
                        if (rawValue !== null && rawValue !== undefined && String(rawValue).trim() !== '') {
                            value = libiDisplayToStorage(rawValue, roleKey, field.key)
                        }
                        await libiPatchRange(SITE_ID, fileId, sheetName, cell.address, {
                            values: [[value]],
                            numberFormat: [[rule.numberFormat]],
                        }, sessionId)
                    }
                }
            }

            await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/application/calculate`, { calculationType: 'Full' }, { headers: { 'workbook-session-id': sessionId } })
            res.json({ message: 'LIBI billing saved successfully', period: context.period, sheets: context.sheets })
        } finally {
            await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to save LIBI billing' })
    }
}

export async function createLibiBillingLetter(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const year = Number(req.body?.year)
        const month = Number(req.body?.month)
        if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
            return res.status(400).json({ message: 'Invalid year or month' })
        }

        const period = libiPeriodForMonth(year, month)
        const session = await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/createSession`, { persistChanges: false })
        const sessionId = session.data.id

        const sheetData = {}
        const amountData = {}
        try {
            const worksheets = await libiListWorksheets(SITE_ID, fileId, sessionId)
            const visible = worksheets.filter(w => w.visibility === 'Visible')

            for (const roleKey of Object.keys(LIBI_SHEET_ROLES)) {
                const expectedName = libiSheetName(period.shortMonth, roleKey)
                const sheet = visible.find(w => w.name.toLowerCase() === expectedName.toLowerCase())
                    || visible.slice().reverse().find(w => libiRoleForSheetName(w.name) === roleKey)
                if (!sheet) throw new Error(`LIBI ${roleKey} worksheet not found`)

                const inspected = await libiInspectWorksheet(SITE_ID, fileId, sheet.name, sessionId)
                const amount = await libiGetAmountTotal(SITE_ID, fileId, sheet.name, sessionId, LIBI_AMOUNT_COLUMNS[roleKey])

                sheetData[roleKey] = inspected
                amountData[roleKey] = amount
            }
        } finally {
            await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${fileId}/workbook/closeSession`, null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }

        const prevDate = new Date(Date.UTC(year, month - 2, 1))
        const prevMonthName = prevDate.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
        const prevYear = prevDate.getUTCFullYear()

        const officeSheet = sheetData.office
        const driverSheet = sheetData.driver

        const data = {
            officeSoaNo: officeSheet?.soa || libiSoaNo(year, month, 'office'),
            officeStartBillingPeriod: `26 ${prevMonthName} ${prevYear}`,
            officeEndBillingPeriod: `25 ${period.monthName} ${year}`,
            officeAmount: Number(amountData.office).toFixed(2),
            officeAmountInWords: libiNumberToWords(amountData.office),
            driverSoaNo: driverSheet?.soa || libiSoaNo(year, month, 'driver'),
            driverStartBillingPeriod: `26 ${prevMonthName} ${prevYear}`,
            driverEndBillingPeriod: `25 ${period.monthName} ${year}`,
            driverAmount: Number(amountData.driver).toFixed(2),
            driverAmountInWords: libiNumberToWords(amountData.driver),
        }

        const today = new Date()
        const monthNameLong = today.toLocaleString('en-US', { month: 'long' })
        data.dateCreated = `${today.getDate()}-${monthNameLong}-${today.getFullYear()}`

        const templatesFolder = 'Templates/libi'
        const draftsFolder = 'BillingLetterDrafts/libi'
        await libiGetOrCreateFolder(SITE_ID, templatesFolder)
        const drafts = await libiGetOrCreateFolder(SITE_ID, draftsFolder)

        const children = await graphRequest('GET', `/sites/${SITE_ID}/drive/root:/${templatesFolder}:/children`)
        const template = (children.data.value || []).find(item =>
            String(item.name || '').toLowerCase() === String(LIBI_LETTER_TEMPLATE).toLowerCase()
        )
        if (!template) throw new Error(`LIBI billing letter template ${LIBI_LETTER_TEMPLATE} not found in ${templatesFolder}`)

        const fileName = `LIBI-BILLING-LETTER-${period.monthName}-${year}.docx`

        const draftChildren = await graphRequest('GET', `/sites/${SITE_ID}/drive/root:/${draftsFolder}:/children`)
        const existing = (draftChildren.data.value || []).find(item =>
            String(item.name || '').toLowerCase() === fileName.toLowerCase()
        )
        if (existing) {
            await graphRequest('DELETE', `/sites/${SITE_ID}/drive/items/${existing.id}`)
        }

        await graphRequest('POST', `/sites/${SITE_ID}/drive/items/${template.id}/copy`, {
            name: fileName,
            parentReference: { id: drafts.id },
        }, { validateStatus: s => s === 202 })

        let doc = null
        for (let i = 0; i < 15; i++) {
            await new Promise(r => setTimeout(r, 1500))
            const refreshed = await graphRequest('GET', `/sites/${SITE_ID}/drive/root:/${draftsFolder}:/children`)
            doc = (refreshed.data.value || []).find(item => item.name === fileName)
            if (doc) break
        }
        if (!doc) throw new Error('Copied LIBI billing letter not found')

        const fileRes = await graphRequest('GET', `/sites/${SITE_ID}/drive/items/${doc.id}/content`, null, { responseType: 'arraybuffer' })
        const zip = new PizZip(fileRes.data)
        const docx = new Docxtemplater(zip, { paragraphLoop: true, linebreaks: true })
        docx.render(data)
        const buffer = docx.getZip().generate({ type: 'nodebuffer' })

        await graphRequest('PUT', `/sites/${SITE_ID}/drive/items/${doc.id}/content`, buffer, {
            headers: {
                'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            },
        })

        res.json({
            documentId: doc.id,
            editUrl: doc.webUrl,
            fileName,
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to create LIBI billing letter' })
    }
}




// ==========================================
// LSI BILLING FUNCTIONS
// ==========================================

function lsiColumnLetter(index) {
    let s = ""
    index += 1
    while (index > 0) {
        const m = (index - 1) % 26
        s = String.fromCharCode(65 + m) + s
        index = Math.floor((index - 1) / 26)
    }
    return s
}

function lsiColumnIndex(letter) {
    const text = String(letter || "").trim().toUpperCase()
    let result = 0
    for (let i = 0; i < text.length; i++) {
        result = result * 26 + (text.charCodeAt(i) - 64)
    }
    return result - 1
}

function lsiNormalizeHeader(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase()
}

function lsiParseTimeParts(value) {
    const text = String(value ?? "").trim()
    if (!text) return null
    const match = text.match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/)
    if (!match) return null
    return { hours: Number(match[1]), minutes: Number(match[2]), seconds: Number(match[3] ?? "0") }
}

function lsiTimePartsToMinutes(parts) {
    return parts.hours * 60 + parts.minutes + parts.seconds / 60
}

function lsiFormatHms(totalMinutes) {
    const totalSeconds = Math.max(0, Math.round(Number(totalMinutes || 0) * 60))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    return hours + ":" + String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0")
}

function lsiEmployeeKind(name, position) {
    const hay = ((name || "") + " " + (position || "")).toLowerCase()
    if (hay.includes("messenger")) return "messenger"
    if (hay.includes("driver")) return "driver"
    return null
}

function lsiFieldsForKind(kind) {
    return LSI_FIELDS.filter(field => Array.isArray(field.kinds) && field.kinds.includes(kind))
}

function lsiDetectFieldKey(header, kind) {
    const h = lsiNormalizeHeader(header)
    const fields = kind ? lsiFieldsForKind(kind) : LSI_FIELDS
    for (const field of fields) {
        if ((field.headerIncludes || []).some(token => h.includes(token))) return field.key
    }
    return null
}


function lsiDisplayRule(kind, fieldKey) {
    if (fieldKey === 'undertime') {
        return { kind: 'minutes', label: 'Total undertime (minutes)', placeholder: '4:00:00 -> 240', storage: 'minutes', numberFormat: '_(* #,##0_);_(* (#,##0);_(* "-"??_);_(@_)' }
    }
    if (fieldKey === 'workedDays') {
        return { kind: 'hmsMinute', label: '[hh]:mm:ss', placeholder: '8:00', storage: 'dayFraction', numberFormat: LSI_TIME_FORMAT }
    }
    if (fieldKey === 'regOt') {
        return { kind: 'hmsMinute', label: '[hh]:mm:ss', placeholder: '0:00:00', storage: 'dayFraction', numberFormat: LSI_TIME_FORMAT }
    }
    return { kind: 'hms', label: '[h]:mm:ss', placeholder: '0:00:00', storage: 'dayFraction', numberFormat: LSI_TIME_FORMAT }
}

function lsiParseDisplayValue(value, kind, fieldKey) {
    const text = String(value ?? '').trim()
    if (!text) return null
    const rule = lsiDisplayRule(kind, fieldKey)
    const parts = lsiParseTimeParts(text)

    if (rule.kind === 'minutes') {
        if (parts) return String(Math.round(lsiTimePartsToMinutes(parts)))
        if (/^\d+(\.\d+)?$/.test(text)) return String(Math.round(Number(text)))
        throw new Error('Invalid undertime "' + value + '". Expected H:MM:SS or minutes.')
    }

    if (rule.kind === 'hmsMinute') {
        if (parts) return lsiFormatHms(Math.floor(lsiTimePartsToMinutes(parts)))
        if (/^\d+(\.\d+)?$/.test(text)) return lsiFormatHms(Math.floor(Number(text) * 60))
        throw new Error('Invalid time "' + value + '". Expected H:MM or H:MM:SS.')
    }

    if (parts) return lsiFormatHms(lsiTimePartsToMinutes(parts))
    if (/^\d+(\.\d+)?$/.test(text)) return lsiFormatHms(Number(text) * 60)
    throw new Error('Invalid time "' + value + '". Expected H:MM or H:MM:SS.')
}

function lsiStorageToDisplay(rawValue, semantic, kind, fieldKey) {
    if (rawValue === '' || rawValue === null || rawValue === undefined) return ''
    const numeric = Number(rawValue)
    if (!Number.isFinite(numeric)) return String(rawValue ?? '')
    const rule = lsiDisplayRule(kind, fieldKey)
    const detected = semantic === 'dayFraction' ? 'dayFraction' : 'minutes'
    const minutes = detected === 'dayFraction' ? numeric * 24 * 60 : numeric
    if (rule.kind === 'minutes') return String(Math.round(minutes))
    if (rule.kind === 'hmsMinute') return lsiFormatHms(Math.floor(minutes))
    return lsiFormatHms(minutes)
}

function lsiDisplayToStorage(displayValue, kind, fieldKey) {
    const canonical = lsiParseDisplayValue(displayValue, kind, fieldKey)
    if (canonical === null) return null
    const rule = lsiDisplayRule(kind, fieldKey)
    let minutes = 0
    if (rule.kind === 'minutes') minutes = Number(canonical)
    else minutes = lsiTimePartsToMinutes(lsiParseTimeParts(canonical))
    if (rule.storage === 'minutes') return Math.round(minutes)
    if (rule.storage === 'hours') return Number((minutes / 60).toFixed(6))
    return minutes / 1440
}

function lsiPeriodForMonth(year, month) {
    const dt = new Date(Date.UTC(year, month - 1, 1))
    const monthName = dt.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    const prev = new Date(Date.UTC(year, month - 2, 1))
    const prevMonthName = prev.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    const prevYear = prev.getUTCFullYear()
    return {
        month,
        year,
        monthName,
        shortMonth: dt.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
        label: prevMonthName + ' 26 - ' + monthName + ' 25, ' + year,
        billingPeriodText: 'FOR THE PERIOD OF ' + prevMonthName + ' 26 - ' + monthName + ' 25, ' + year,
        prevMonthName,
        prevYear,
    }
}

function lsiPayrollPeriods(year, month) {
    const dt = new Date(Date.UTC(year, month - 1, 1))
    const monthName = dt.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    const prev = new Date(Date.UTC(year, month - 2, 1))
    const prevMonthName = prev.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
    return {
        first: prevMonthName + ' 26 - ' + monthName + ' 10, ' + year,
        second: monthName + ' 11-25',
    }
}

function lsiSoaNo(year, month) {
    const mm = String(month).padStart(2, '0')
    return 'LSI-DMS-' + year + '-' + mm + '-25'
}

function lsiSheetName(monthName, year) {
    return monthName + ' ' + year
}

function lsiDetectPayrollPeriodColumn(headerRow, headerValues) {
    for (let c = 0; c < Math.max(headerRow?.length || 0, headerValues?.length || 0); c++) {
        const h = lsiNormalizeHeader(headerRow?.[c] ?? headerValues?.[c])
        if (h.includes('payroll period') || (h.includes('payroll') && h.includes('period'))) return c
    }
    return null
}

function lsiDetectNameColumn(headerRow, headerValues) {
    for (let c = 0; c < Math.max(headerRow?.length || 0, headerValues?.length || 0); c++) {
        const h = lsiNormalizeHeader(headerRow?.[c] ?? headerValues?.[c])
        if (h === 'name' || h === 'employee name' || h === 'employee' || h.includes('employee name')) return c
    }
    return null
}

function lsiDetectPositionColumn(headerRow, headerValues) {
    for (let c = 0; c < Math.max(headerRow?.length || 0, headerValues?.length || 0); c++) {
        const h = lsiNormalizeHeader(headerRow?.[c] ?? headerValues?.[c])
        if (h === 'position' || h === 'designation' || h === 'job title' || h.includes('position')) return c
    }
    return null
}

function lsiClassifyPayrollPeriod(value) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim()
    if (!text) return null
    if (/\b26\b/.test(text) && /\b10\b/.test(text)) return 'first'
    if (/\b11\b/.test(text) && /\b25\b/.test(text)) return 'second'
    return null
}

async function lsiFindItemByName(siteId, folderPath, name) {
    const res = await graphRequest('GET', '/sites/' + siteId + '/drive/root:/' + folderPath + ':/children')
    return res.data.value.find(item => item.name === name)
}

async function lsiGetOrCreateFolder(siteId, folderPath) {
    try {
        const res = await graphRequest('GET', '/sites/' + siteId + '/drive/root:/' + folderPath)
        return res.data
    } catch (err) {
        if (err?.response?.status !== 404) throw err
        const parts = folderPath.split('/').filter(Boolean)
        let parentId = null
        let currentPath = ''
        for (const part of parts) {
            currentPath += '/' + part
            try {
                const existing = await graphRequest('GET', '/sites/' + siteId + '/drive/root:' + currentPath)
                parentId = existing.data.id
            } catch (innerErr) {
                if (innerErr?.response?.status !== 404) throw innerErr
                const parent = parentId
                    ? await graphRequest('GET', '/sites/' + siteId + '/drive/items/' + parentId)
                    : await graphRequest('GET', '/sites/' + siteId + '/drive/root')
                const created = await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + parent.data.id + '/children', {
                    name: part,
                    folder: {},
                    '@microsoft.graph.conflictBehavior': 'fail',
                })
                parentId = created.data.id
            }
        }
        const finalRes = await graphRequest('GET', '/sites/' + siteId + '/drive/root:/' + folderPath)
        return finalRes.data
    }
}

async function lsiCopyWorkbookFile(siteId, sourceItemId, destFolderId, fileName) {
    await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + sourceItemId + '/copy', {
        name: fileName,
        parentReference: { id: destFolderId },
    }, { validateStatus: s => s === 202 })

    for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 1500))
        const children = await graphRequest('GET', '/sites/' + siteId + '/drive/items/' + destFolderId + '/children')
        const found = children.data.value.find(f => f.name === fileName)
        if (found) return found
    }
    throw new Error('Copied workbook ' + fileName + ' not found')
}

async function lsiListWorksheets(siteId, fileId, sessionId) {
    const res = await graphRequest('GET', '/sites/' + siteId + '/drive/items/' + fileId + '/workbook/worksheets', null, {
        headers: sessionId ? { 'workbook-session-id': sessionId } : {},
    })
    return res.data.value || []
}

async function lsiGetUsedRange(siteId, fileId, sheetName, sessionId) {
    return graphRequest('GET', "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sheetName) + "')/usedRange(valuesOnly=false)", null, {
        headers: sessionId ? { 'workbook-session-id': sessionId } : {},
    })
}

async function lsiGetRange(siteId, fileId, sheetName, address, select, sessionId) {
    const suffix = select ? '?$select=' + select : ''
    return graphRequest(
        'GET',
        "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sheetName) + "')/range(address='" + address + "')" + suffix,
        null,
        { headers: sessionId ? { 'workbook-session-id': sessionId } : {} }
    )
}

async function lsiPatchRange(siteId, fileId, sheetName, address, body, sessionId) {
    return graphRequest(
        'PATCH',
        "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sheetName) + "')/range(address='" + address + "')",
        body,
        { headers: sessionId ? { 'workbook-session-id': sessionId } : {} }
    )
}

async function lsiManualCopyWorksheet(siteId, fileId, sourceSheetName, newSheetName, sessionId) {
    const headers = sessionId ? { 'workbook-session-id': sessionId } : {}
    const addRes = await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + fileId + '/workbook/worksheets/add', { name: newSheetName }, { headers })
    const used = await lsiGetUsedRange(siteId, fileId, sourceSheetName, sessionId)
    const address = String(used.data.address || '').split('!')[1]
    if (!address) return addRes.data

    const rowCount = used.data.rowCount || 0
    const colCount = used.data.columnCount || 0
    const rowStart = (used.data.rowIndex || 0) + 1
    const colStart = (used.data.columnIndex || 0) + 1
    const chunkRows = 20

    for (let r = 0; r < rowCount; r += chunkRows) {
        const rows = Math.min(chunkRows, rowCount - r)
        const startRow = rowStart + r
        const endRow = startRow + rows - 1
        const startCol = lsiColumnLetter(colStart - 1)
        const endCol = lsiColumnLetter(colStart + colCount - 2)
        const chunkAddress = startCol + startRow + ':' + endCol + endRow
        const chunk = await lsiGetRange(siteId, fileId, sourceSheetName, chunkAddress, 'values,formulas,numberFormat', sessionId)
        await lsiPatchRange(siteId, fileId, newSheetName, chunkAddress, {
            values: chunk.data.values,
            formulas: chunk.data.formulas,
            numberFormat: chunk.data.numberFormat,
        }, sessionId)
    }

    for (let c = 0; c < colCount; c++) {
        const colLetter = lsiColumnLetter(colStart - 1 + c)
        const colAddress = colLetter + ':' + colLetter
        try {
            const srcFormat = await graphRequest('GET', "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sourceSheetName) + "')/range(address='" + colAddress + "')/format?$select=columnWidth", null, { headers })
            const columnWidth = srcFormat.data?.columnWidth
            if (typeof columnWidth === 'number') {
                await graphRequest('PATCH', "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(newSheetName) + "')/range(address='" + colAddress + "')/format", { columnWidth }, { headers })
            }
        } catch { /* best effort */ }
    }

    for (let r = 0; r < rowCount; r++) {
        const rowNumber = rowStart + r
        const rowAddress = rowNumber + ':' + rowNumber
        try {
            const srcFormat = await graphRequest('GET', "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sourceSheetName) + "')/range(address='" + rowAddress + "')/format?$select=rowHeight", null, { headers })
            const rowHeight = srcFormat.data?.rowHeight
            if (typeof rowHeight === 'number') {
                await graphRequest('PATCH', "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(newSheetName) + "')/range(address='" + rowAddress + "')/format", { rowHeight }, { headers })
            }
        } catch { /* best effort */ }
    }

    // shortcut: manual copy preserves values/formulas/number formats and column/row sizes; cell-level fills/fonts/borders/merges may differ from template.
    return addRes.data
}

async function lsiCopyWorksheetViaOfficeScript(siteId, fileId, sourceSheetName, newSheetName) {
    const webhookUrl = process.env.LSI_COPY_WORKSHEET_WEBHOOK_URL
    if (!webhookUrl) return null

    const res = await axios.post(webhookUrl, {
        siteId,
        fileId,
        sourceSheetName,
        newSheetName,
    }, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 120000,
        validateStatus: () => true,
    })

    if (res.status < 200 || res.status >= 300) {
        const detail = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
        throw new Error('LSI Office Script copy failed (' + res.status + '): ' + detail)
    }
    return res.data
}

async function lsiCopyWorksheet(siteId, fileId, sourceSheetName, newSheetName, sessionId) {
    const headers = sessionId ? { 'workbook-session-id': sessionId } : {}
    const source = encodeURIComponent(sourceSheetName)
    const body = { name: newSheetName }
    const paths = [
        "https://graph.microsoft.com/v1.0/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + source + "')/copy",
        "https://graph.microsoft.com/beta/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + source + "')/copy",
    ]

    let lastErr
    for (const path of paths) {
        try {
            const res = await graphRequest('POST', path, body, { headers })
            return res.data
        } catch (err) {
            lastErr = err
            const status = err?.response?.status
            const message = err?.response?.data?.error?.message || ''
            if (status === 400 || status === 404 || /segment 'copy'/i.test(message) || /not found/i.test(message)) {
                continue
            }
            throw err
        }
    }

    try {
        const scriptResult = await lsiCopyWorksheetViaOfficeScript(siteId, fileId, sourceSheetName, newSheetName)
        if (scriptResult) return scriptResult
    } catch (err) {
        console.error('[LSI] Office Script worksheet copy failed:', err?.message || err)
        throw err
    }

    console.warn('[LSI] worksheet copy endpoint unavailable, falling back to manual copy:', lastErr?.response?.data?.error?.message || lastErr?.message)
    return lsiManualCopyWorksheet(siteId, fileId, sourceSheetName, newSheetName, sessionId)
}

async function lsiMoveWorksheetToEnd(siteId, fileId, sheetName, sessionId) {
    const headers = sessionId ? { 'workbook-session-id': sessionId } : {}
    const worksheets = await lsiListWorksheets(siteId, fileId, sessionId)
    const idx = worksheets.findIndex(w => w.name.toLowerCase() === String(sheetName).toLowerCase())
    if (idx === -1) return
    const endPosition = Math.max(worksheets.length - 1, 0)
    if (idx === endPosition) return
    await graphRequest(
        'PATCH',
        "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sheetName) + "')",
        { position: endPosition },
        { headers, validateStatus: s => s >= 200 && s < 300 || s === 404 }
    )
}

async function lsiDeleteWorksheet(siteId, fileId, sheetName, sessionId) {
    return graphRequest('DELETE', "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sheetName) + "')", null, {
        headers: sessionId ? { 'workbook-session-id': sessionId } : {},
        validateStatus: s => s >= 200 && s < 300 || s === 404,
    })
}

async function lsiClearWorksheetInputs(siteId, fileId, sheetName, sessionId) {
    const cfg = LSI_SHEET
    if (cfg?.soaAddress) {
        await lsiPatchRange(siteId, fileId, sheetName, cfg.soaAddress, { values: [[null]] }, sessionId)
    }

    const usedRes = await lsiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const used = usedRes.data
    const formulas = used.formulas || []
    const values = used.values || []
    const rowIndex = used.rowIndex || 0
    const colIndex = used.columnIndex || 0
    const headerRowIdx = (cfg?.headerRow || 7) - 1 - rowIndex
    if (headerRowIdx < 0 || headerRowIdx >= formulas.length) return

    const headerRow = formulas[headerRowIdx] || []
    const headerValues = values[headerRowIdx] || []
    const fieldColumns = []
    for (let c = 0; c < Math.max(headerRow.length, headerValues.length); c++) {
        const key = lsiDetectFieldKey(headerRow[c] ?? headerValues[c], null)
        if (key && !fieldColumns.includes(c)) fieldColumns.push(c)
    }
    if (fieldColumns.length === 0) return

    // LSI 4-row block: rows 1/3 are formatted/formula rows; rows 2/4 are user-input rows.
    // Clear only non-formula cells in managed input columns so row 2/4 start blank on generation.
    const addresses = []
    for (let r = headerRowIdx + 1; r < formulas.length; r++) {
        const rowFormulas = formulas[r] || []
        for (const col of fieldColumns) {
            const formula = rowFormulas[col]
            if (typeof formula === 'string' && formula.startsWith('=')) continue
            addresses.push(lsiColumnLetter(colIndex + col) + String(rowIndex + r + 1))
        }
    }

    const unique = [...new Set(addresses)]
    for (let i = 0; i < unique.length; i += 20) {
        const chunk = unique.slice(i, i + 20)
        const requests = chunk.map((address, idx) => ({
            id: 'clear-' + (i + idx),
            method: 'PATCH',
            url: "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sheetName) + "')/range(address='" + address + "')",
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[null]] },
        }))
        await graphBatchRequest(requests, sessionId)
    }
}

async function lsiUpdatePayrollPeriods(siteId, fileId, sheetName, year, month, sessionId) {
    const usedRes = await lsiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const used = usedRes.data
    const values = used.values || []
    const formulas = used.formulas || []
    const rowIndex = used.rowIndex || 0
    const colIndex = used.columnIndex || 0
    const cfg = LSI_SHEET
    const headerRowNumber = cfg?.headerRow || 7
    const headerRowIdx = headerRowNumber - 1 - rowIndex
    if (headerRowIdx < 0 || headerRowIdx >= values.length) return

    const headerRow = formulas[headerRowIdx] || values[headerRowIdx] || []
    const headerValues = values[headerRowIdx] || []
    let ppCol = lsiDetectPayrollPeriodColumn(headerRow, headerValues)
    const nameCol = lsiDetectNameColumn(headerRow, headerValues) ?? 2
    if (ppCol === null) {
        const fallback = values[headerRowIdx + 1] || []
        const c4 = String(fallback[4] ?? '').trim()
        const c3 = String(fallback[3] ?? '').trim()
        if (c4 && !/^\d+(\.\d+)?$/.test(c4)) ppCol = 4
        else if (c3 && !/^\d+(\.\d+)?$/.test(c3)) ppCol = 3
        else ppCol = 4
    }

    const periods = lsiPayrollPeriods(year, month)
    const updates = []
    const seen = new Set()
    let slot = 0
    let lastPayrollRow = -10

    for (let r = headerRowIdx + 1; r < values.length; r++) {
        const row = values[r] || []
        const fRow = formulas[r] || []
        const name = String(row[nameCol] ?? row[2] ?? row[1] ?? '').trim()
        const isNamedPayrollRow = !!name && !/^name$/i.test(name) && !/^total/i.test(name)

        const raw = row[ppCol]
        const ppText = String(raw ?? '').replace(/\s+/g, ' ').trim()
        const classified = lsiClassifyPayrollPeriod(ppText)
        const looksLikePayrollRow = classified !== null || /\b\d{1,2}\s*-\s*\d{1,2}\b/.test(ppText)
        if (!looksLikePayrollRow) continue
        if (!isNamedPayrollRow && r !== lastPayrollRow + 2) continue
        if (typeof fRow[ppCol] === 'string' && fRow[ppCol].startsWith('=')) continue

        const address = lsiColumnLetter(colIndex + ppCol) + String(rowIndex + r + 1)
        if (seen.has(address)) continue
        seen.add(address)

        const desired = slot % 2 === 0 ? periods.first : periods.second
        slot += 1
        lastPayrollRow = r
        if (ppText === desired) continue
        updates.push({ address, value: desired })
    }

    for (let i = 0; i < updates.length; i += 20) {
        const chunk = updates.slice(i, i + 20)
        const requests = chunk.map((u, idx) => ({
            id: 'pp-' + (i + idx),
            method: 'PATCH',
            url: "/sites/" + siteId + "/drive/items/" + fileId + "/workbook/worksheets('" + encodeURIComponent(sheetName) + "')/range(address='" + u.address + "')",
            headers: { 'Content-Type': 'application/json' },
            body: { values: [[u.value]] },
        }))
        await graphBatchRequest(requests, sessionId)
    }
}

async function lsiInspectWorksheet(siteId, fileId, sheetName, sessionId) {
    const usedRes = await lsiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const used = usedRes.data
    const address = String(used.address || '').split('!')[1]
    const formulas = used.formulas || []
    const values = used.values || []
    const numberFormats = used.numberFormat || []
    const rowIndex = used.rowIndex || 0
    const colIndex = used.columnIndex || 0

    const cfg = LSI_SHEET
    const headerRowNumber = cfg?.headerRow || 7
    const headerRowIdx = headerRowNumber - 1 - rowIndex
    const headerRow = formulas[headerRowIdx] || values[headerRowIdx] || []
    const headerValues = values[headerRowIdx] || []

    const nameCol = lsiDetectNameColumn(headerRow, headerValues) ?? 2
    const positionCol = lsiDetectPositionColumn(headerRow, headerValues) ?? (nameCol === 2 ? 3 : 1)
    const payrollPeriodCol = lsiDetectPayrollPeriodColumn(headerRow, headerValues)

    const rows = []
    let lastPairRow = -10
    let lastPairName = ''
    let lastPairPosition = ''
    for (let r = 0; r < formulas.length; r++) {
        const excelRow = rowIndex + r + 1
        const rowValues = values[r] || []
        const rowFormulas = formulas[r] || []
        const rawName = String(rowValues[nameCol] ?? rowValues[2] ?? rowValues[1] ?? '').trim()
        const rawPosition = String(rowValues[positionCol] ?? rowValues[3] ?? rowValues[2] ?? '').trim()

        let name = rawName
        let position = rawPosition
        if (!name || /^name$/i.test(name) || /^total/i.test(name)) {
            if (r === lastPairRow + 2 && lastPairName) {
                name = lastPairName
                if (!position) position = lastPairPosition
            }
        }

        const kind = lsiEmployeeKind(name, position)
        if (!kind) continue

        const inputs = {}
        let hasInput = false
        const allowedFields = lsiFieldsForKind(kind)

        for (const field of allowedFields) {
            let col = undefined
            for (let c = 0; c < Math.max(headerRow.length, headerValues.length); c++) {
                const key = lsiDetectFieldKey(headerRow[c] ?? headerValues[c], kind)
                if (key === field.key) { col = c; break }
            }
            if (col === undefined) continue
            const below = r + 1
            if (below >= formulas.length) continue
            const amountFormula = rowFormulas[col]
            const inputFormula = formulas[below]?.[col]
            const isAmountFormula = typeof amountFormula === 'string' && amountFormula.startsWith('=')
            const isInputCell = !((typeof inputFormula === 'string') && inputFormula.startsWith('='))
            if (!isAmountFormula || !isInputCell) continue
            const inputAddress = lsiColumnLetter(colIndex + col) + String(rowIndex + below + 1)
            const raw = values[below]?.[col]
            const nf = numberFormats[below]?.[col]
            const amountFormulaText = typeof amountFormula === 'string' ? amountFormula : ''
            const isDayFraction = /\*\s*24\b|\*\s*\(\s*[^)]*\*?\s*24/.test(amountFormulaText)
            const semantic = isDayFraction ? 'dayFraction' : 'minutes'
            const displayRule = lsiDisplayRule(kind, field.key)
            inputs[field.key] = {
                address: inputAddress,
                value: lsiStorageToDisplay(raw, semantic, kind, field.key),
                rawValue: raw,
                numberFormat: nf,
                amountRow: excelRow,
                amountAddress: lsiColumnLetter(colIndex + col) + String(excelRow),
                semantic,
                displayKind: displayRule.kind,
            }
            hasInput = true
        }

        if (!hasInput) continue

        const payrollPeriodValue = payrollPeriodCol !== null
            ? rowValues[payrollPeriodCol]
            : (rowValues[4] ?? rowValues[3])
        rows.push({
            row: excelRow,
            name,
            position,
            payrollPeriod: String(payrollPeriodValue ?? '').trim(),
            employeeKind: kind,
            inputs,
        })
        lastPairRow = r
        lastPairName = name
        lastPairPosition = position
    }

    let billingPeriod = ''
    let soa = ''
    if (cfg?.billingPeriodAddress) {
        const bp = await lsiGetRange(siteId, fileId, sheetName, cfg.billingPeriodAddress, 'values', sessionId)
        billingPeriod = String(bp.data.values?.[0]?.[0] ?? '').trim()
    }
    if (cfg?.soaAddress) {
        const sn = await lsiGetRange(siteId, fileId, sheetName, cfg.soaAddress, 'values', sessionId)
        soa = String(sn.data.values?.[0]?.[0] ?? '').trim()
    }

    const fieldColumns = {}
    for (const field of LSI_FIELDS) {
        for (let c = 0; c < Math.max(headerRow.length, headerValues.length); c++) {
            const key = lsiDetectFieldKey(headerRow[c] ?? headerValues[c], null)
            if (key === field.key && fieldColumns[key] === undefined) fieldColumns[key] = lsiColumnLetter(colIndex + c)
        }
    }

    return {
        name: sheetName,
        address,
        headerRow: headerRowNumber,
        billingPeriod,
        soa,
        rows,
        fieldColumns,
    }
}

async function lsiGetAmountTotal(siteId, fileId, sheetName, sessionId, amountColumnLetter) {
    const usedRes = await lsiGetUsedRange(siteId, fileId, sheetName, sessionId)
    const values = usedRes.data?.values || []
    const colIndex = Number(usedRes.data?.columnIndex || 0)
    const amountCol = lsiColumnIndex(amountColumnLetter) - colIndex

    const numericCandidates = []
    let totalRowAmount = null
    for (let r = 0; r < values.length; r++) {
        const row = values[r] || []
        const rowHasTotal = row.some(cell => /total/i.test(String(cell ?? '')))
        const amountValue = amountCol >= 0 && amountCol < row.length ? row[amountCol] : null
        if (typeof amountValue === 'number' && Number.isFinite(amountValue)) {
            numericCandidates.push(amountValue)
            if (rowHasTotal) totalRowAmount = amountValue
        } else if (amountCol < 0) {
            const numericCells = row.filter(cell => typeof cell === 'number' && Number.isFinite(cell))
            if (numericCells.length && rowHasTotal) {
                totalRowAmount = numericCells[numericCells.length - 1]
            }
        }
    }

    if (totalRowAmount !== null) return totalRowAmount
    if (numericCandidates.length) return numericCandidates[numericCandidates.length - 1]
    throw new Error('Amount total not found in ' + sheetName)
}

function lsiNumberToWords(amount) {
    const value = Number(amount)
    if (!Number.isFinite(value)) throw new Error('Invalid amount for words conversion')

    const negative = value < 0
    const absolute = Math.abs(value)
    const pesos = Math.floor(absolute + 1e-9)
    const centavos = Math.round((absolute - pesos) * 100)

    const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine']
    const teens = ['Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
    const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
    const scales = ['', 'Thousand', 'Million', 'Billion', 'Trillion']

    const convertHundreds = (n) => {
        const parts = []
        const hundreds = Math.floor(n / 100)
        const remainder = n % 100
        if (hundreds) parts.push(ones[hundreds] + ' Hundred')
        if (remainder >= 20) {
            const ten = Math.floor(remainder / 10)
            const one = remainder % 10
            parts.push(tens[ten] + (one ? '-' + ones[one] : ''))
        } else if (remainder >= 10) {
            parts.push(teens[remainder - 10])
        } else if (remainder > 0) {
            parts.push(ones[remainder])
        }
        return parts.join(' ')
    }

    const convertInteger = (n) => {
        if (n === 0) return 'Zero'
        const groups = []
        let remaining = n
        while (remaining > 0) {
            groups.push(remaining % 1000)
            remaining = Math.floor(remaining / 1000)
        }
        const words = []
        for (let i = groups.length - 1; i >= 0; i--) {
            if (groups[i] === 0) continue
            const groupWords = convertHundreds(groups[i])
            if (i > 0) words.push((groupWords + ' ' + scales[i]).trim())
            else words.push(groupWords)
        }
        return words.join(' ').trim()
    }

    const pesoWords = convertInteger(pesos)
    const centavoText = String(centavos).padStart(2, '0')
    const result = pesoWords + ' Pesos and ' + centavoText + '/100'
    return negative ? 'Negative ' + result : result
}

async function lsiResolveYearWorkbook(siteId, year, month) {
    const templatesFolder = 'Templates/lsi'
    const draftsFolder = 'BillingLetterDrafts/lsi'
    await lsiGetOrCreateFolder(siteId, templatesFolder)
    await lsiGetOrCreateFolder(siteId, draftsFolder)

    const templateName = LSI_TEMPLATES.billing(year)
    let template = await lsiFindItemByName(siteId, templatesFolder, templateName)

    if (!template && month === 1) {
        const prevYear = year - 1
        const prevName = LSI_TEMPLATES.billing(prevYear)
        const prev = await lsiFindItemByName(siteId, templatesFolder, prevName)
        if (!prev) throw new Error('Previous year LSI template ' + prevName + ' not found')

        const drafts = await lsiGetOrCreateFolder(siteId, draftsFolder)
        const archiveName = LSI_DRAFTS.previousYearArchive(prevYear)
        const existingArchive = await lsiFindItemByName(siteId, draftsFolder, archiveName)
        if (!existingArchive) {
            await lsiCopyWorkbookFile(siteId, prev.id, drafts.id, archiveName)
        }

        const templates = await lsiGetOrCreateFolder(siteId, templatesFolder)
        template = await lsiCopyWorkbookFile(siteId, prev.id, templates.id, templateName)

        const session = await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + template.id + '/workbook/createSession', { persistChanges: true })
        const sessionId = session.data.id
        try {
            const worksheets = await lsiListWorksheets(siteId, template.id, sessionId)
            const visible = worksheets.filter(w => w.visibility === 'Visible')
            const source = visible[visible.length - 1]
            if (!source) throw new Error('LSI template must contain at least one worksheet')
            const name = lsiSheetName('January', year)
            await lsiCopyWorksheet(siteId, template.id, source.name, name, sessionId)
            await lsiClearWorksheetInputs(siteId, template.id, name, sessionId)
            await lsiMoveWorksheetToEnd(siteId, template.id, name, sessionId)
            await lsiPatchRange(siteId, template.id, name, LSI_SHEET.billingPeriodAddress, { values: [[lsiPeriodForMonth(year, 1).billingPeriodText]] }, sessionId)
            await lsiPatchRange(siteId, template.id, name, LSI_SHEET.soaAddress, { values: [[lsiSoaNo(year, 1)]] }, sessionId)
            await lsiUpdatePayrollPeriods(siteId, template.id, name, year, 1, sessionId)
            for (const ws of visible) {
                await lsiDeleteWorksheet(siteId, template.id, ws.name, sessionId)
            }
            await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + template.id + '/workbook/application/calculate', { calculationType: 'Full' }, { headers: { 'workbook-session-id': sessionId } })
        } finally {
            await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + template.id + '/workbook/closeSession', null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }
    }

    if (!template) throw new Error('LSI template ' + templateName + ' not found in Templates/lsi')
    return template
}

async function lsiEnsureMonthWorksheet(siteId, fileId, year, month) {
    const period = lsiPeriodForMonth(year, month)
    const session = await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + fileId + '/workbook/createSession', { persistChanges: true })
    const sessionId = session.data.id
    try {
        const worksheets = await lsiListWorksheets(siteId, fileId, sessionId)
        const visible = worksheets.filter(w => w.visibility === 'Visible')
        const source = visible[visible.length - 1]
        if (!source) throw new Error('LSI workbook must contain at least one worksheet')

        const targetName = lsiSheetName(period.monthName, year)
        const exists = visible.find(v => v.name.toLowerCase() === targetName.toLowerCase())
        if (!exists) {
            await lsiCopyWorksheet(siteId, fileId, source.name, targetName, sessionId)
            await lsiClearWorksheetInputs(siteId, fileId, targetName, sessionId)
            await lsiMoveWorksheetToEnd(siteId, fileId, targetName, sessionId)
        }

        await lsiPatchRange(siteId, fileId, targetName, LSI_SHEET.billingPeriodAddress, { values: [[period.billingPeriodText]] }, sessionId)
        await lsiPatchRange(siteId, fileId, targetName, LSI_SHEET.soaAddress, { values: [[lsiSoaNo(year, month)]] }, sessionId)
        await lsiUpdatePayrollPeriods(siteId, fileId, targetName, year, month, sessionId)

        await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + fileId + '/workbook/application/calculate', { calculationType: 'Full' }, { headers: { 'workbook-session-id': sessionId } })
        return { period, sheetName: targetName }
    } finally {
        await graphRequest('POST', '/sites/' + siteId + '/drive/items/' + fileId + '/workbook/closeSession', null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
    }
}

// ==========================================
// LSI BILLING ROUTE HANDLERS
// ==========================================

export async function createLsiBilling(req, res) {
    try {
        const { year, month } = req.body
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const y = Number(year)
        const m = Number(month)
        if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
            return res.status(400).json({ message: 'Invalid year or month' })
        }

        const workbook = await lsiResolveYearWorkbook(SITE_ID, y, m)
        const result = await lsiEnsureMonthWorksheet(SITE_ID, workbook.id, y, m)

        res.json({
            documentId: workbook.id,
            editUrl: workbook.webUrl,
            fileName: workbook.name,
            period: result.period,
            sheetName: result.sheetName,
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to create LSI billing' })
    }
}

export async function getLsiTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const year = Number(req.query.year)
        const month = Number(req.query.month)
        if (!Number.isInteger(year) || !Number.isInteger(month)) {
            return res.status(400).json({ message: 'year and month query parameters are required' })
        }

        const period = lsiPeriodForMonth(year, month)
        const session = await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + fileId + '/workbook/createSession', { persistChanges: false })
        const sessionId = session.data.id
        try {
            const worksheets = await lsiListWorksheets(SITE_ID, fileId, sessionId)
            const visible = worksheets.filter(w => w.visibility === 'Visible')
            const expectedName = lsiSheetName(period.monthName, year)
            const sheet = visible.find(w => w.name.toLowerCase() === expectedName.toLowerCase()) || visible[visible.length - 1]
            if (!sheet) throw new Error('LSI worksheet not found')
            const inspected = await lsiInspectWorksheet(SITE_ID, fileId, sheet.name, sessionId)
            res.json({ fileId, period, sheet: inspected })
        } finally {
            await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + fileId + '/workbook/closeSession', null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to read LSI billing tables' })
    }
}

export async function saveLsiTables(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const { year, month, sheet } = req.body
        const y = Number(year)
        const m = Number(month)
        if (!Number.isInteger(y) || !Number.isInteger(m) || !sheet || typeof sheet !== 'object') {
            return res.status(400).json({ message: 'Invalid LSI save payload' })
        }

        const context = await lsiEnsureMonthWorksheet(SITE_ID, fileId, y, m)
        const session = await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + fileId + '/workbook/createSession', { persistChanges: true })
        const sessionId = session.data.id
        try {
            const sheetName = context.sheetName
            if (sheet.soa !== undefined) {
                await lsiPatchRange(SITE_ID, fileId, sheetName, LSI_SHEET.soaAddress, { values: [[String(sheet.soa)]] }, sessionId)
            }
            if (sheet.billingPeriod !== undefined) {
                await lsiPatchRange(SITE_ID, fileId, sheetName, LSI_SHEET.billingPeriodAddress, { values: [[String(sheet.billingPeriod)]] }, sessionId)
            }

            const rows = Array.isArray(sheet.rows) ? sheet.rows : []
            for (const row of rows) {
                const kind = row.employeeKind || lsiEmployeeKind(row.name, row.position)
                const allowed = new Set(lsiFieldsForKind(kind).map(f => f.key))
                const inputs = row.inputs || {}
                for (const field of LSI_FIELDS) {
                    if (!allowed.has(field.key)) continue
                    const cell = inputs[field.key]
                    if (!cell?.address) continue
                    const rawValue = cell.value
                    let value = null
                    const rule = lsiDisplayRule(kind, field.key)
                    if (rawValue !== null && rawValue !== undefined && String(rawValue).trim() !== '') {
                        value = lsiDisplayToStorage(rawValue, kind, field.key)
                    }
                    await lsiPatchRange(SITE_ID, fileId, sheetName, cell.address, {
                        values: [[value]],
                        numberFormat: [[rule.numberFormat]],
                    }, sessionId)
                }
            }

            await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + fileId + '/workbook/application/calculate', { calculationType: 'Full' }, { headers: { 'workbook-session-id': sessionId } })
            res.json({ message: 'LSI billing saved successfully', period: context.period, sheetName: context.sheetName })
        } finally {
            await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + fileId + '/workbook/closeSession', null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to save LSI billing' })
    }
}

export async function createLsiBillingLetter(req, res) {
    try {
        const SITE_ID = process.env.SHAREPOINT_SITE_ID
        const { fileId } = req.params
        const year = Number(req.body?.year)
        const month = Number(req.body?.month)
        if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
            return res.status(400).json({ message: 'Invalid year or month' })
        }

        const period = lsiPeriodForMonth(year, month)
        const session = await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + fileId + '/workbook/createSession', { persistChanges: false })
        const sessionId = session.data.id

        let inspected
        let amount
        try {
            const worksheets = await lsiListWorksheets(SITE_ID, fileId, sessionId)
            const visible = worksheets.filter(w => w.visibility === 'Visible')
            const expectedName = lsiSheetName(period.monthName, year)
            const sheet = visible.find(w => w.name.toLowerCase() === expectedName.toLowerCase()) || visible[visible.length - 1]
            if (!sheet) throw new Error('LSI worksheet not found')
            inspected = await lsiInspectWorksheet(SITE_ID, fileId, sheet.name, sessionId)
            amount = await lsiGetAmountTotal(SITE_ID, fileId, sheet.name, sessionId, LSI_AMOUNT_COLUMN)
        } finally {
            await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + fileId + '/workbook/closeSession', null, { headers: { 'workbook-session-id': sessionId } }).catch(() => {})
        }

        const prevDate = new Date(Date.UTC(year, month - 2, 1))
        const prevMonthName = prevDate.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
        const prevYear = prevDate.getUTCFullYear()

        // shortcut: LSI letter placeholder names/amount column may differ from template; confirm against live LSI-BILLING-LETTER-TEMPLATE.docx.
        const data = {
            soaNo: inspected?.soa || lsiSoaNo(year, month),
            startBillingPeriod: '26 ' + prevMonthName + ' ' + prevYear,
            endBillingPeriod: '25 ' + period.monthName + ' ' + year,
            amount: Number(amount).toFixed(2),
            amountInWords: lsiNumberToWords(amount),
            billingPeriod: inspected?.billingPeriod || period.billingPeriodText,
        }

        const today = new Date()
        const monthNameLong = today.toLocaleString('en-US', { month: 'long' })
        data.dateCreated = today.getDate() + '-' + monthNameLong + '-' + today.getFullYear()

        const templatesFolder = 'Templates/lsi'
        const draftsFolder = 'BillingLetterDrafts/lsi'
        await lsiGetOrCreateFolder(SITE_ID, templatesFolder)
        const drafts = await lsiGetOrCreateFolder(SITE_ID, draftsFolder)

        const children = await graphRequest('GET', '/sites/' + SITE_ID + '/drive/root:/' + templatesFolder + ':/children')
        const template = (children.data.value || []).find(item =>
            String(item.name || '').toLowerCase() === String(LSI_LETTER_TEMPLATE).toLowerCase()
        )
        if (!template) throw new Error('LSI billing letter template ' + LSI_LETTER_TEMPLATE + ' not found in ' + templatesFolder)

        const fileName = 'LSI-BILLING-LETTER-' + period.monthName + '-' + year + '.docx'

        const draftChildren = await graphRequest('GET', '/sites/' + SITE_ID + '/drive/root:/' + draftsFolder + ':/children')
        const existing = (draftChildren.data.value || []).find(item =>
            String(item.name || '').toLowerCase() === fileName.toLowerCase()
        )
        if (existing) {
            await graphRequest('DELETE', '/sites/' + SITE_ID + '/drive/items/' + existing.id)
        }

        await graphRequest('POST', '/sites/' + SITE_ID + '/drive/items/' + template.id + '/copy', {
            name: fileName,
            parentReference: { id: drafts.id },
        }, { validateStatus: s => s === 202 })

        let doc = null
        for (let i = 0; i < 15; i++) {
            await new Promise(r => setTimeout(r, 1500))
            const refreshed = await graphRequest('GET', '/sites/' + SITE_ID + '/drive/root:/' + draftsFolder + ':/children')
            doc = (refreshed.data.value || []).find(item => item.name === fileName)
            if (doc) break
        }
        if (!doc) throw new Error('Copied LSI billing letter not found')

        const fileRes = await graphRequest('GET', '/sites/' + SITE_ID + '/drive/items/' + doc.id + '/content', null, { responseType: 'arraybuffer' })
        const zip = new PizZip(fileRes.data)
        const docx = new Docxtemplater(zip, { paragraphLoop: true, linebreaks: true })
        docx.render(data)
        const buffer = docx.getZip().generate({ type: 'nodebuffer' })

        await graphRequest('PUT', '/sites/' + SITE_ID + '/drive/items/' + doc.id + '/content', buffer, {
            headers: {
                'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            },
        })

        res.json({
            documentId: doc.id,
            editUrl: doc.webUrl,
            fileName,
        })
    } catch (err) {
        console.error(err?.response?.data || err)
        res.status(500).json({ message: err?.message || 'Failed to create LSI billing letter' })
    }
}
