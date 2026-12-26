import { addMonths } from '@/utils/date';
import { decodeCompanyExtras, encodeCompanyExtras, isSealDataUrl } from '@/utils/companySeal';
import { isEarlyInvoice, invoiceDisplayMonths, invoiceIssueDate, invoiceCoversMonth } from '@/utils/invoiceSchedule';
import type {
  AppState,
  BillingType,
  Client,
  ClientEvent,
  ClientEventType,
  ClientStatus,
  CompanySettings,
  CopayRatio,
  Invoice,
  InvoiceBillingCategory,
  InvoiceStatus,
  LateAdjustment,
  PaymentMethod,
  RentalItem,
  TaxCategory,
  UsageEntry,
} from '@/types';
import { DEFAULT_ITEMS } from '@/data/defaultItems';
import { supabase } from '@/supabaseClient';

export function newId(): string {
  return crypto.randomUUID();
}

function defaultCompany(): CompanySettings {
  return {
    companyName: '株式会社グッドライフ',
    address: '和歌山市内原876-1',
    phone: '',
    fax: '',
    bankInfo: '',
  };
}

function emptyState(): AppState {
  return {
    version: 1,
    clients: [],
    items: [],
    usageEntries: [],
    invoices: [],
    invoiceSeq: 1,
    company: defaultCompany(),
    clientEvents: [],
    lateAdjustments: [],
  };
}

// ==================== DB(snake_case) <-> ドメイン型(camelCase)の変換 ====================
// テーブル定義は supabase/schema.sql を参照。

const CLIENT_NUMBER_PREFIX = 'rental-billing:customer-number:v1:';

function clientNoteFields(raw: unknown): Pick<Client, 'note' | 'customerNumber'> {
  const note = typeof raw === 'string' ? raw : '';
  if (note.startsWith(CLIENT_NUMBER_PREFIX)) {
    try {
      const value = JSON.parse(note.slice(CLIENT_NUMBER_PREFIX.length));
      if (typeof value.note === 'string' && typeof value.number === 'string' && /^[0-9]+$/.test(value.number)) {
        return { note: value.note, customerNumber: value.number };
      }
    } catch { /* 旧来の備考は文字列として扱う */ }
  }
  return { note };
}

function encodeClientNote(note: string, number?: string): string {
  return number ? CLIENT_NUMBER_PREFIX + JSON.stringify({ note, number }) : note;
}

function clientFromDb(r: Record<string, unknown>): Client {
  return {
    id: r.id as string,
    name: r.name as string,
    kana: r.kana as string,
    careLevel: r.care_level as string,
    copayRatio: r.copay_ratio as CopayRatio,
    paymentMethod: r.payment_method as PaymentMethod,
    address: r.address as string,
    phone: r.phone as string,
    careOfficeName: r.care_office_name as string,
    careManagerName: r.care_manager_name as string,
    salesRepName: r.sales_rep_name as string,
    status: r.status as ClientStatus,
    ...clientNoteFields(r.note),
  };
}
function clientToDb(c: Client) {
  return {
    id: c.id,
    name: c.name,
    kana: c.kana,
    care_level: c.careLevel,
    copay_ratio: c.copayRatio,
    payment_method: c.paymentMethod,
    address: c.address,
    phone: c.phone,
    care_office_name: c.careOfficeName,
    care_manager_name: c.careManagerName,
    sales_rep_name: c.salesRepName,
    status: c.status,
    note: encodeClientNote(c.note, c.customerNumber),
  };
}

function itemFromDb(r: Record<string, unknown>): RentalItem {
  return {
    id: r.id as string,
    name: r.name as string,
    category: r.category as string,
    billingType: r.billing_type as BillingType,
    unitPrice: Number(r.unit_price),
    note: r.note as string,
  };
}
function itemToDb(i: RentalItem) {
  return {
    id: i.id,
    name: i.name,
    category: i.category,
    billing_type: i.billingType,
    unit_price: i.unitPrice,
    note: i.note,
  };
}

function usageEntryFromDb(r: Record<string, unknown>): UsageEntry {
  return {
    id: r.id as string,
    clientId: r.client_id as string,
    yearMonth: r.year_month as string,
    itemId: r.item_id as string,
    itemName: r.item_name as string,
    quantity: Number(r.quantity),
    unitPrice: Number(r.unit_price),
    amount: Number(r.amount),
    taxCategory: r.tax_category as TaxCategory,
    note: r.note as string,
    enteredAt: r.entered_at as string,
  };
}
function usageEntryToDb(u: UsageEntry) {
  return {
    id: u.id,
    client_id: u.clientId,
    year_month: u.yearMonth,
    item_id: u.itemId,
    item_name: u.itemName,
    quantity: u.quantity,
    unit_price: u.unitPrice,
    amount: u.amount,
    tax_category: u.taxCategory,
    note: u.note,
    entered_at: u.enteredAt,
  };
}

function invoiceFromDb(r: Record<string, unknown>): Invoice {
  return {
    id: r.id as string,
    invoiceNo: r.invoice_no as string,
    clientId: r.client_id as string,
    cycleStartMonth: r.cycle_start_month as string,
    cycleEndMonth: r.cycle_end_month as string,
    months: (r.months as Invoice['months']) ?? [],
    billingTiming: (r.months as Invoice['months'] | null)?.find((month) => month.billingTiming)?.billingTiming,
    adjustments: (r.adjustments as Invoice['adjustments']) ?? [],
    totalAmount: Number(r.total_amount),
    nonTaxableTotal: Number(r.non_taxable_total),
    taxableTotal: Number(r.taxable_total),
    billingCategory: r.billing_category as InvoiceBillingCategory,
    status: r.status as InvoiceStatus,
    issuedDate: (r.issued_date as string | null) ?? null,
    paidDate: (r.paid_date as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}
function invoiceToDb(i: Invoice) {
  return {
    id: i.id,
    invoice_no: i.invoiceNo,
    client_id: i.clientId,
    cycle_start_month: i.cycleStartMonth,
    cycle_end_month: i.cycleEndMonth,
    months: invoiceDisplayMonths(i).map((month, index) => ({ ...month, billingTiming: index === 0 ? (isEarlyInvoice(i) ? 'early' : 'regular') : undefined })),
    adjustments: i.adjustments,
    total_amount: i.totalAmount,
    non_taxable_total: i.nonTaxableTotal,
    taxable_total: i.taxableTotal,
    billing_category: i.billingCategory,
    status: i.status,
    issued_date: invoiceIssueDate(i),
    paid_date: i.paidDate,
    created_at: i.createdAt,
  };
}

function clientEventFromDb(r: Record<string, unknown>): ClientEvent {
  return {
    id: r.id as string,
    clientId: r.client_id as string,
    type: r.type as ClientEventType,
    date: r.date as string,
    content: r.content as string,
    note: r.note as string,
    createdAt: r.created_at as string,
  };
}
function clientEventToDb(e: ClientEvent) {
  return {
    id: e.id,
    client_id: e.clientId,
    type: e.type,
    date: e.date,
    content: e.content,
    note: e.note,
    created_at: e.createdAt,
  };
}

function lateAdjustmentFromDb(r: Record<string, unknown>): LateAdjustment {
  return {
    id: r.id as string,
    clientId: r.client_id as string,
    originalYearMonth: r.original_year_month as string,
    billedYearMonth: r.billed_year_month as string,
    reason: r.reason as string,
    billingType: r.billing_type as BillingType,
    itemName: r.item_name as string,
    quantity: Number(r.quantity),
    unitPrice: Number(r.unit_price),
    amount: Number(r.amount),
    taxCategory: r.tax_category as TaxCategory,
    note: r.note as string,
    createdAt: r.created_at as string,
  };
}
function lateAdjustmentToDb(a: LateAdjustment) {
  return {
    id: a.id,
    client_id: a.clientId,
    original_year_month: a.originalYearMonth,
    billed_year_month: a.billedYearMonth,
    reason: a.reason,
    billing_type: a.billingType,
    item_name: a.itemName,
    quantity: a.quantity,
    unit_price: a.unitPrice,
    amount: a.amount,
    tax_category: a.taxCategory,
    note: a.note,
    created_at: a.createdAt,
  };
}

// ==================== Supabaseからの一括取得 ====================

// PostgREST(Supabase)は select('*') だけだとサーバー側の既定の行数上限で
// 結果が切り詰められることがある(データ件数が多い利用者ほど影響を受け、
// 「読み込むたびに一部の利用者が消える」ように見える不具合の原因だった)。
// .range() で明示的にページングし、上限に関わらず全件を確実に取得する。
// サーバー側の上限が、ここで指定するFETCH_PAGE_SIZEより小さい可能性も
// あるため、「要求したページサイズちょうど返ってきたか」ではなく、
// 「実際に返ってきた件数」を見てfromを進め、空ページが返るまで続ける
// (サーバーが要求より少ない件数しか返さない場合でも正しく全件たどれる)。
const FETCH_PAGE_SIZE = 500;

async function fetchAllRows<T extends Record<string, unknown>>(table: string): Promise<T[]> {
  const rows: T[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .range(from, from + FETCH_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data ?? []) as T[];
    if (page.length === 0) break;
    rows.push(...page);
    from += page.length;
  }
  return rows;
}

async function fetchAllFromSupabase(): Promise<AppState> {
  const [clientRows, itemRows, usageRows, invoiceRows, eventRows, adjustmentRows, companyRes] = await Promise.all([
    fetchAllRows<Record<string, unknown>>('clients'),
    fetchAllRows<Record<string, unknown>>('items'),
    fetchAllRows<Record<string, unknown>>('usage_entries'),
    fetchAllRows<Record<string, unknown>>('invoices'),
    fetchAllRows<Record<string, unknown>>('client_events'),
    fetchAllRows<Record<string, unknown>>('late_adjustments'),
    supabase.from('company_settings').select('*').eq('id', 1).maybeSingle(),
  ]);

  if (companyRes.error) throw companyRes.error;

  let items = itemRows.map(itemFromDb);
  if (items.length === 0) {
    // 品目マスタが空(初回セットアップ時)は、初期品目をSupabase側にも投入しておく。
    const seeded = DEFAULT_ITEMS.map((item) => ({ ...item, id: newId() }));
    const { error } = await supabase.from('items').insert(seeded.map(itemToDb));
    if (!error) items = seeded;
  }

  const companyRow = companyRes.data as Record<string, unknown> | null;
  const company: CompanySettings = companyRow
    ? {
        companyName: companyRow.company_name as string,
        address: companyRow.address as string,
        phone: companyRow.phone as string,
        fax: companyRow.fax as string,
        ...decodeCompanyExtras(companyRow.bank_info),
      }
    : defaultCompany();
  const invoiceSeq = companyRow ? Number(companyRow.invoice_seq) : 1;

  return {
    version: 1,
    clients: clientRows.map(clientFromDb),
    items,
    usageEntries: usageRows.map(usageEntryFromDb),
    invoices: invoiceRows.map(invoiceFromDb),
    invoiceSeq,
    company,
    clientEvents: eventRows.map(clientEventFromDb),
    lateAdjustments: adjustmentRows.map(lateAdjustmentFromDb),
  };
}

// ==================== Store ====================
// 複数拠点(複数パソコン)で同じデータを共有するため、Supabase(共有データベース)に
// 読み書きする。書き込み操作は「ローカルの状態をすぐ更新して画面に反映」→
// 「裏でSupabaseへ反映」という楽観的更新にして、これまで通り呼び出し側は
// 同期的に使える(await不要)ようにしている。他のパソコンでの変更は、
// 画面遷移のたび・タブに戻ってきたタイミングで自動的に取り込まれる
// (常時ポーリングはしていない。編集中の入力欄が予期せず巻き戻るのを防ぐため)。
class Store {
  private state: AppState = emptyState();
  private listeners: Array<() => void> = [];
  private ready = false;
  private loadError: string | null = null;
  // 進行中の書き込み(Supabaseへの反映待ち)の件数。0より大きい間はrefresh()を
  // 見送る(取り込みなど大量書き込みの途中でrefreshNow()が走ると、まだ
  // Supabase側に反映されていない変更がサーバーからの再取得で巻き戻ってしまう
  // 事故を防ぐため)。書き込みが全て終わった時点で、保留していた再取得を行う。
  private pendingWrites = 0;
  private writeRevision = 0;
  private refreshRequest = 0;
  private appliedRefresh = 0;
  private deletingInvoiceIds = new Set<string>();
  private refreshPendingAfterWrites = false;

  constructor() {
    void this.refresh(true);
  }

  getState(): AppState {
    return this.state;
  }

  isReady(): boolean {
    return this.ready;
  }

  getLoadError(): string | null {
    return this.loadError;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private notify() {
    for (const l of this.listeners) l();
  }

  /** Supabaseへの書き込みPromiseを進行中として登録し、完了時に保留中のrefreshがあれば実行する */
  private trackWrite(promise: Promise<boolean>): Promise<boolean> {
    this.pendingWrites++;
    this.writeRevision++;
    return promise.finally(() => {
      this.pendingWrites--;
      if (this.pendingWrites === 0 && this.refreshPendingAfterWrites) {
        this.refreshPendingAfterWrites = false;
        void this.refresh(false);
      }
    });
  }

  /**
   * Supabaseへの1回の書き込みを実行し、成否をboolean化する(失敗時はコンソールにも記録)。
   * ネットワーク断・タイムアウトなど、Supabase側が{error}を返す前に例外として
   * 投げてくる失敗もここで必ず捕まえる。ここで例外を外に漏らすと、Excel一括取り込みの
   * ようにPromise.allでまとめてawaitしている処理全体が、1件のネットワーク瞬断だけで
   * 丸ごと中断してしまう(以降の利用者が軒並み未処理のまま残る)ため。
   */
  private async runWrite(
    op: PromiseLike<{ error: { message: string } | null }>,
    label: string
  ): Promise<boolean> {
    try {
      const { error } = await op;
      if (error) {
        console.error(label, error);
        return false;
      }
      return true;
    } catch (err) {
      console.error(label, err);
      return false;
    }
  }

  private async refresh(isInitial: boolean) {
    if (!isInitial && this.pendingWrites > 0) {
      // 書き込みの反映を待ってから改めて取得する
      this.refreshPendingAfterWrites = true;
      return;
    }
    const request = ++this.refreshRequest;
    const revision = this.writeRevision;
    try {
      const fresh = await fetchAllFromSupabase();
      // 削除・保存より前に取得を始めた結果で、更新済みの画面を巻き戻さない。
      if (request < this.appliedRefresh || revision !== this.writeRevision) return;
      this.appliedRefresh = request;
      this.state = fresh;
      this.loadError = null;
      this.ready = true;
      this.notify();
    } catch (err) {
      console.error('Supabaseからのデータ取得に失敗しました', err);
      if (isInitial && !this.ready) {
        this.loadError =
          'データベースに接続できませんでした。インターネット接続を確認し、画面を再読み込みしてください。';
        this.ready = true;
        this.notify();
      }
      // 画面遷移時などの再取得が一時的に失敗しても、表示中のデータはそのまま残す。
    }
  }

  /** 他のパソコンでの変更を取り込むため、画面遷移時などに呼び出す */
  refreshNow() {
    void this.refresh(false);
  }

  // ---- Client ----
  /** 戻り値のPromiseはSupabaseへの反映が成功したかどうか(取り込み等、結果を確認したい呼び出し元向け) */
  upsertClient(client: Client): Promise<boolean> {
    const idx = this.state.clients.findIndex((c) => c.id === client.id);
    if (idx >= 0) this.state.clients[idx] = client;
    else this.state.clients.push(client);
    this.notify();
    return this.trackWrite(
      this.runWrite(supabase.from('clients').upsert(clientToDb(client)), 'client upsert failed')
    );
  }

  setClientCustomerNumber(id: string, number: string): Promise<boolean> {
    const client = this.state.clients.find((entry) => entry.id === id);
    if (!client || client.customerNumber || !/^[0-9]+$/.test(number)) return Promise.resolve(false);
    return this.trackWrite((async () => {
      // 他の端末で備考や顧客番号が変わっていた場合は上書きしない。
      const saved = await this.runWrite(supabase.from('clients')
        .update({ note: encodeClientNote(client.note, number) })
        .eq('id', id).eq('note', client.note).select('id').single(), 'customer number update failed');
      if (saved) {
        this.state.clients = this.state.clients.map((entry) => entry.id === id ? { ...entry, customerNumber: number } : entry);
        this.notify();
      }
      return saved;
    })());
  }

  deleteClient(id: string): Promise<boolean> {
    this.state.clients = this.state.clients.filter((c) => c.id !== id);
    this.state.usageEntries = this.state.usageEntries.filter((u) => u.clientId !== id);
    this.state.invoices = this.state.invoices.filter((i) => i.clientId !== id);
    this.state.clientEvents = this.state.clientEvents.filter((e) => e.clientId !== id);
    this.state.lateAdjustments = this.state.lateAdjustments.filter((a) => a.clientId !== id);
    this.notify();
    return this.trackWrite(
      (async () => {
        const results = await Promise.all([
          this.runWrite(supabase.from('usage_entries').delete().eq('client_id', id), 'usage_entries delete failed (deleteClient)'),
          this.runWrite(supabase.from('invoices').delete().eq('client_id', id), 'invoices delete failed (deleteClient)'),
          this.runWrite(supabase.from('client_events').delete().eq('client_id', id), 'client_events delete failed (deleteClient)'),
          this.runWrite(supabase.from('late_adjustments').delete().eq('client_id', id), 'late_adjustments delete failed (deleteClient)'),
        ]);
        const clientOk = await this.runWrite(supabase.from('clients').delete().eq('id', id), 'client delete failed');
        return results.every(Boolean) && clientOk;
      })()
    );
  }

  // ---- RentalItem ----
  upsertItem(item: RentalItem): Promise<boolean> {
    const idx = this.state.items.findIndex((i) => i.id === item.id);
    if (idx >= 0) this.state.items[idx] = item;
    else this.state.items.push(item);
    this.notify();
    return this.trackWrite(this.runWrite(supabase.from('items').upsert(itemToDb(item)), 'item upsert failed'));
  }

  deleteItem(id: string): Promise<boolean> {
    this.state.items = this.state.items.filter((i) => i.id !== id);
    this.notify();
    return this.trackWrite(this.runWrite(supabase.from('items').delete().eq('id', id), 'item delete failed'));
  }

  // ---- UsageEntry ----
  setUsageEntriesForMonth(clientId: string, yearMonth: string, entries: UsageEntry[]): Promise<boolean> {
    this.state.usageEntries = this.state.usageEntries.filter(
      (u) => !(u.clientId === clientId && u.yearMonth === yearMonth)
    );
    this.state.usageEntries.push(...entries);
    this.notify();
    return this.trackWrite(
      (async () => {
        const delOk = await this.runWrite(
          supabase.from('usage_entries').delete().eq('client_id', clientId).eq('year_month', yearMonth),
          'usage_entries delete failed'
        );
        if (!delOk) return false;
        if (entries.length === 0) return true;
        return this.runWrite(
          supabase.from('usage_entries').insert(entries.map(usageEntryToDb)),
          'usage_entries insert failed'
        );
      })()
    );
  }

  // ---- Invoice ----
  saveInvoice(invoice: Invoice): Promise<boolean> {
    if (this.deletingInvoiceIds.has(invoice.id)) return Promise.resolve(false);
    const idx = this.state.invoices.findIndex((i) => i.id === invoice.id);
    if (idx >= 0) this.state.invoices[idx] = invoice;
    else this.state.invoices.push(invoice);
    this.notify();
    return this.trackWrite(
      this.runWrite(supabase.from('invoices').upsert(invoiceToDb(invoice)), 'invoice upsert failed')
    );
  }

  /** 再発行前に共有DBの最新実績と請求書を取得する。失敗時は更新しない。 */
  async fetchInvoiceReissueState(): Promise<AppState> {
    return fetchAllFromSupabase();
  }

  reissueInvoice(current: Invoice, updated: Invoice): Promise<boolean> {
    if (current.paidDate || this.pendingWrites > 0 || this.deletingInvoiceIds.has(current.id)) return Promise.resolve(false);
    return this.trackWrite((async () => {
      const row = invoiceToDb(updated);
      const saved = await this.runWrite(supabase.from('invoices').update({
        months: row.months, adjustments: row.adjustments, status: 'issued',
        total_amount: row.total_amount, non_taxable_total: row.non_taxable_total,
        taxable_total: row.taxable_total,
      }).eq('id', current.id).is('paid_date', null)
        .eq('total_amount', current.totalAmount)
        .eq('months', JSON.stringify(current.months))
        .eq('adjustments', JSON.stringify(current.adjustments))
        .select('id').single(), 'invoice reissue failed');
      if (saved) {
        this.state.invoices = this.state.invoices.map((invoice) => invoice.id === current.id ? updated : invoice);
        this.notify();
      }
      return saved;
    })());
  }

  async markInvoicesPaid(ids: string[], paidDate: string): Promise<string[]> {
    const updatedIds: string[] = [];
    const eligibleIds = [...new Set(ids)].filter((id) => this.state.invoices.some((invoice) =>
      invoice.id === id && invoice.status === 'issued' && invoice.totalAmount !== 0 &&
      !invoice.paidDate && !this.deletingInvoiceIds.has(id)));
    await this.trackWrite((async () => {
      for (let offset = 0; offset < eligibleIds.length; offset += 100) {
        try {
          const { data, error } = await supabase.from('invoices').update({ paid_date: paidDate })
            .in('id', eligibleIds.slice(offset, offset + 100)).eq('status', 'issued')
            .neq('total_amount', 0).is('paid_date', null).select('id');
          if (error) throw error;
          const saved = new Set((data ?? []).map((row) => row.id as string));
          updatedIds.push(...saved);
          this.state.invoices = this.state.invoices.map((invoice) =>
            saved.has(invoice.id) ? { ...invoice, paidDate } : invoice);
        } catch (error) {
          console.error('bulk invoice payment update failed', error);
        }
      }
      this.notify();
      return updatedIds.length === eligibleIds.length;
    })());
    return updatedIds;
  }

  updateInvoiceEndingMonth(current: Invoice, updated: Invoice): Promise<boolean> {
    if (current.paidDate || this.pendingWrites > 0 || this.deletingInvoiceIds.has(current.id)) return Promise.resolve(false);
    return this.trackWrite((async () => {
      const row = invoiceToDb(updated);
      const saved = await this.runWrite(supabase.from('invoices').update({
        months: row.months, total_amount: row.total_amount,
        non_taxable_total: row.non_taxable_total, taxable_total: row.taxable_total,
      }).eq('id', current.id).is('paid_date', null).eq('total_amount', current.totalAmount)
        .select('id').single(), 'invoice ending charge update failed');
      if (saved) {
        this.state.invoices = this.state.invoices.map((entry) => entry.id === current.id ? updated : entry);
        this.notify();
      }
      return saved;
    })());
  }

  async fetchInvoiceById(id: string): Promise<Invoice | null> {
    const { data, error } = await supabase.from('invoices').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data ? invoiceFromDb(data) : null;
  }

  async fetchBillableInvoicesForMonth(clientId: string, month: string): Promise<Invoice[]> {
    const { data, error } = await supabase.from('invoices').select('*')
      .eq('client_id', clientId).lte('cycle_start_month', month).gte('cycle_end_month', addMonths(month, -1))
      .neq('total_amount', 0);
    if (error) throw error;
    return (data ?? []).map(invoiceFromDb).filter((invoice) => invoiceCoversMonth(invoice, month));
  }

  async deleteInvoice(id: string): Promise<boolean> {
    // 保存処理が後から削除済みの請求書を書き戻すことを防ぐ。
    if (this.pendingWrites > 0 || !this.state.invoices.some((invoice) => invoice.id === id)) return false;
    this.deletingInvoiceIds.add(id);
    try {
      return await this.trackWrite((async () => {
        const deleted = await this.runWrite(
          supabase.from('invoices').delete().eq('id', id).select('id').single(),
          'invoice delete failed'
        );
        if (deleted) {
          this.state.invoices = this.state.invoices.filter((invoice) => invoice.id !== id);
          this.notify();
        }
        return deleted;
      })());
    } finally {
      this.deletingInvoiceIds.delete(id);
    }
  }

  // ---- ClientEvent(新規・終了・休止などの履歴) ----
  upsertClientEvent(event: ClientEvent): Promise<boolean> {
    const idx = this.state.clientEvents.findIndex((e) => e.id === event.id);
    if (idx >= 0) this.state.clientEvents[idx] = event;
    else this.state.clientEvents.push(event);
    this.notify();
    return this.trackWrite(
      this.runWrite(supabase.from('client_events').upsert(clientEventToDb(event)), 'client_event upsert failed')
    );
  }

  deleteClientEvent(id: string): Promise<boolean> {
    this.state.clientEvents = this.state.clientEvents.filter((e) => e.id !== id);
    this.notify();
    return this.trackWrite(
      this.runWrite(supabase.from('client_events').delete().eq('id', id), 'client_event delete failed')
    );
  }

  // ---- LateAdjustment(月遅れ等の調整) ----
  upsertLateAdjustment(adjustment: LateAdjustment): Promise<boolean> {
    const idx = this.state.lateAdjustments.findIndex((a) => a.id === adjustment.id);
    if (idx >= 0) this.state.lateAdjustments[idx] = adjustment;
    else this.state.lateAdjustments.push(adjustment);
    this.notify();
    return this.trackWrite(
      this.runWrite(
        supabase.from('late_adjustments').upsert(lateAdjustmentToDb(adjustment)),
        'late_adjustment upsert failed'
      )
    );
  }

  deleteLateAdjustment(id: string): Promise<boolean> {
    this.state.lateAdjustments = this.state.lateAdjustments.filter((a) => a.id !== id);
    this.notify();
    return this.trackWrite(
      this.runWrite(supabase.from('late_adjustments').delete().eq('id', id), 'late_adjustment delete failed')
    );
  }

  // ---- Company settings ----
  updateCompany(company: Omit<CompanySettings, 'sealDataUrl' | 'bankInfo'> & { bankInfo?: string }): Promise<boolean> {
    return this.saveCompanySettings({
      company_name: company.companyName,
      address: company.address,
      phone: company.phone,
      fax: company.fax,
    }, company.bankInfo);
  }

  updateCompanySeal(sealDataUrl: string): Promise<boolean> {
    if (sealDataUrl !== '' && !isSealDataUrl(sealDataUrl)) return Promise.resolve(false);
    return this.saveCompanySettings({}, undefined, sealDataUrl);
  }

  private saveCompanySettings(fields: Record<string, string>, bankInfo?: string, sealDataUrl?: string): Promise<boolean> {
    return this.trackWrite((async () => {
      try {
        // 振込先と社印は同じ列にある。変更する方だけを最新の保存値に反映する。
        if (bankInfo !== undefined || sealDataUrl !== undefined) {
          const current = await supabase.from('company_settings').select('bank_info').eq('id', 1).single();
          if (current.error) throw current.error;
          const extras = decodeCompanyExtras(current.data.bank_info);
          fields.bank_info = encodeCompanyExtras({
            bankInfo: bankInfo ?? extras.bankInfo,
            sealDataUrl: sealDataUrl ?? extras.sealDataUrl,
          });
        }
        const saved = await supabase.from('company_settings').update(fields).eq('id', 1)
          .select('company_name,address,phone,fax,bank_info').single();
        if (saved.error) throw saved.error;
        this.state.company = {
          companyName: saved.data.company_name,
          address: saved.data.address,
          phone: saved.data.phone,
          fax: saved.data.fax,
          ...decodeCompanyExtras(saved.data.bank_info),
        };
        this.notify();
        return true;
      } catch (error) {
        console.error('company update failed', error);
        return false;
      }
    })());
  }

  nextInvoiceNo(): string {
    const seq = this.state.invoiceSeq;
    this.state.invoiceSeq += 1;
    const now = new Date();
    const prefix = `${now.getFullYear()}`;
    void this.trackWrite(
      this.runWrite(
        supabase.from('company_settings').update({ invoice_seq: this.state.invoiceSeq }).eq('id', 1),
        'invoice_seq update failed'
      )
    );
    return `INV-${prefix}-${String(seq).padStart(4, '0')}`;
  }
}

export const store = new Store();
