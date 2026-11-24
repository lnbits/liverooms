import {
  storageGet,
  storageSet,
  storageGetPaginated,
  createInvoicePublic,
  invoiceStatus,
  listUserWallets,
  randomId,
  now
} from 'lnbits:extension/host'
import {createRooms, invoke} from './rooms.js'
const app = createRooms({
  db: {
    get(table, id) {
      const value = storageGet({table, id}).dataJson
      return value ? JSON.parse(value) : null
    },
    set(table, row) {
      storageSet({table, dataJson: JSON.stringify(row)})
    },
    list(table, filters, limit, offset) {
      const p = storageGetPaginated({
        table,
        filtersJson: JSON.stringify(filters),
        search: '',
        searchFields: [],
        sortBy: 'created_at',
        descending: true,
        limit,
        offset
      })
      return {rows: JSON.parse(p.rowsJson), total: Number(p.total)}
    }
  },
  id: prefix => randomId({prefix}).id,
  now: () => Number(now().timestamp),
  wallets: () =>
    listUserWallets({walletType: undefined}).wallets.map(w => ({
      id: w.id,
      name: w.name,
      wallet_type: w.walletType,
      receiving_ready: w.receivingReady
    })),
  invoice: (sourceId, amount, memo) =>
    createInvoicePublic({sourceId, amount, currency: 'sat', memo, extra: []}),
  invoiceStatus: (paymentHash, sourceId) =>
    invoiceStatus({paymentHash, sourceId})
})
export const metadata = json => invoke(app, 'metadata', json)
export const listRooms = json => invoke(app, 'listRooms', json)
export const createRoom = json => invoke(app, 'createRoom', json)
export const hostSession = json => invoke(app, 'hostSession', json)
export const startRoom = json => invoke(app, 'startRoom', json)
export const endRoom = json => invoke(app, 'endRoom', json)
export const destinations = json => invoke(app, 'destinations', json)
export const overview = json => invoke(app, 'overview', json)
export const getRoom = json => invoke(app, 'getRoom', json)
export const join = json => invoke(app, 'join', json)
export const sessionStatus = json => invoke(app, 'sessionStatus', json)
export const authorize = json => invoke(app, 'authorize', json)
export const requestSpeak = json => invoke(app, 'requestSpeak', json)
export const moderate = json => invoke(app, 'moderate', json)
export const createPurchase = json => invoke(app, 'createPurchase', json)
export const purchaseStatus = json => invoke(app, 'purchaseStatus', json)
export const purchaseHistory = json => invoke(app, 'purchaseHistory', json)
export const highlight = json => invoke(app, 'highlight', json)
export const deleteHighlight = json => invoke(app, 'deleteHighlight', json)
export const recordPayment = json => invoke(app, 'recordPayment', json)
export const highlights = json => invoke(app, 'highlights', json)
export const policy = json => invoke(app, 'policy', json)
