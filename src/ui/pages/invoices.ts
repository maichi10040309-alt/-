import { compareCustomerNumbers, customerSortOptions, type CustomerSort } from '@/utils/customerSort';
import { isSealDataUrl } from '@/utils/companySeal';
import { isEarlyInvoice, invoiceIssueDate, invoiceDisplayMonths } from '@/utils/invoiceSchedule';
import { invoiceDebitDates } from '@/utils/debitDate';
import { fitInvoiceForPrint, waitForInvoiceImages } from '@/utils/invoicePrint';
import { store, newId } from '@/store';
import type { BillingType, Client, CopayRatio, Invoice, LateAdjustment, TaxCategory } from '@/types';
import { INVOICE_BILLING_CATEGORY_LABELS, TAX_CATEGORY_LABELS } from '@/types';
import { escapeHtml, formatYen } from '@/utils/format';
import {
  addMonths,
  currentYearMonth,
  formatDateJapanese,
  formatYmJapanese,
  isValidYearMonth,
  parseYearMonth,
  todayIso,
} from '@/utils/date';
import { recalculateInvoice, buildInvoiceMonths, endingChargeMonths, getClientCycles, type BillingCycle } from '@/utils/billing';
import { navigate } from '@/ui/router';
import { showAlert, showConfirm } from '@/ui/components/dialog';
import { chooseEndingCharge, type EndingSelection } from '@/ui/components/endingInvoiceDialog';
import { openModal } from '@/ui/components/modal';
import { clientStatusBadge } from '@/ui/pages/clients';

const COMPACT_COPAY_LABELS: Record<CopayRatio, string> = {
  '1': '1割',
  '2': '2割',
  '3': '3割',
  seiho: '生保',
};

const BILLING_TYPE_LABELS: Record<BillingType, string> = {
  insurance: '保険',
  private: '自費',
};

let referenceMonth = currentYearMonth();
let invoiceCustomerSort: CustomerSort = 'default';
let invoicePaymentFilter: 'unpaid' | 'paid' = 'unpaid';
function matchesPaymentFilter(invoice: Invoice): boolean {
  return invoicePaymentFilter === 'paid' ? !!invoice.paidDate : !invoice.paidDate;
}
const selectedInvoiceIds = new Set<string>();
const attemptedDraftIds = new Set<string>();
let issuingExistingDrafts = false;
let markingSelectedPaid = false;
let selectedPaymentDate = todayIso();

/** 以前の下書きも番号・発行日を保持しながら発行済みに移行する。 */
async function issueExistingDrafts() {
  if (issuingExistingDrafts) return;
  const drafts = store.getState().invoices.filter((invoice) => invoice.status === 'draft' && invoice.totalAmount !== 0 && !attemptedDraftIds.has(invoice.id));
  if (!drafts.length) return;
  issuingExistingDrafts = true;
  let failed = 0;
  try {
    for (const draft of drafts) {
      attemptedDraftIds.add(draft.id);
      const current = store.getState().invoices.find((invoice) => invoice.id === draft.id);
      if (!current || current.status !== 'draft') continue;
      try {
        if (!await store.saveInvoice({ ...current, status: 'issued',
          invoiceNo: current.invoiceNo || store.nextInvoiceNo(), issuedDate: invoiceIssueDate(current) })) failed++;
      } catch { failed++; }
    }
  } finally {
    issuingExistingDrafts = false;
  }
  if (failed) await showAlert(`${failed}件の請求書を発行済みとして保存できませんでした。通信状態を確認し、再読み込みしてください。`);
}

type PrintInvoiceMode = 'all' | 'unpaid' | 'paid' | 'selected';

function invoicesForPrinting(invoices: Invoice[], mode: PrintInvoiceMode): Invoice[] {
  return invoices.filter((invoice) => invoice.status === 'issued' && invoice.totalAmount !== 0 &&
    (mode === 'all' || (mode === 'paid' && !!invoice.paidDate) ||
      (mode === 'unpaid' && !invoice.paidDate) || (mode === 'selected' && selectedInvoiceIds.has(invoice.id))));
}

let preparingBatchPrint = false;
async function printInvoiceBatch(invoices: Invoice[]) {
  if (preparingBatchPrint) return;
  preparingBatchPrint = true;
  document.querySelector('#invoice-batch-print')?.remove();
  const container = document.createElement('div');
  container.id = 'invoice-batch-print';
  const clientsById = new Map(store.getState().clients.map((client) => [client.id, client]));
  const ordered = [...invoices].sort((a, b) =>
    compareCustomerNumbers(clientsById.get(a.clientId), clientsById.get(b.clientId), 'asc'));
  container.innerHTML = ordered.map(invoiceSheetHtml).join('');
  container.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
  document.body.append(container);
  document.body.classList.add('invoice-batch-printing');
  try {
    await waitForInvoiceImages(container);
    fitInvoiceForPrint();
    window.print();
  } catch (error) {
    container.remove();
    document.body.classList.remove('invoice-batch-printing');
    throw error;
  } finally { preparingBatchPrint = false; }
}

/** そのサイクルの指定区分(保険/自費)に、請求すべき実績(利用実績 or 月遅れ調整)があるかどうか */
function cycleCategoryHasData(cycle: BillingCycle, category: BillingType): boolean {
  const { usageEntries, lateAdjustments, items, invoices } = store.getState();
  const preview = buildInvoiceMonths(cycle, usageEntries, lateAdjustments, items, category, { excludedMonths: endingChargeMonths(invoices, cycle.clientId, category) });
  return preview.totalAmount !== 0 && (preview.months.some((m) => m.lines.length > 0) || preview.adjustments.length > 0);
}

function categoryInvoiceOf(cycle: BillingCycle, category: BillingType): Invoice | null {
  return category === 'insurance' ? cycle.insuranceInvoice : cycle.privateInvoice;
}

/** 「請求対象(未請求)」に表示されていない利用者について、その理由を説明する文言を返す */
function clientDueStatusLabel(
  client: Client,
  usageEntries: ReturnType<typeof store.getState>['usageEntries'],
  invoices: Invoice[],
  referenceMonth: string
): string {
  if (client.paymentMethod === 'cash') {
    return '都度現金払いのため自動請求対象外です。「月次利用入力」で利用者と対象月を選んで発行してください。';
  }
  const cycles = getClientCycles(client, usageEntries, invoices, referenceMonth);
  if (cycles.length === 0) {
    return '利用実績がまだ入力されていません。';
  }
  const latest = cycles[cycles.length - 1];
  const periodLabel = `${formatYmJapanese(latest.cycleStartMonth)} 〜 ${formatYmJapanese(latest.cycleEndMonth)}分`;
  if (!latest.isDue) {
    return `${periodLabel}は進行中のサイクルです。${formatYmJapanese(addMonths(latest.cycleEndMonth, 1))}になると自動的に請求対象になります(急ぐ場合は「早期請求」から作成できます)。`;
  }
  if (latest.combinedInvoice) {
    return `${periodLabel}は請求済みです(旧形式の請求書)。`;
  }
  const stillPending = (['insurance', 'private'] as const).some(
    (category) => !categoryInvoiceOf(latest, category) && cycleCategoryHasData(latest, category)
  );
  if (stillPending) {
    return '上の「請求対象(未請求)」の「今回分」または「過去の未請求分」に表示されています。';
  }
  if (!latest.insuranceInvoice && !latest.privateInvoice) return `${periodLabel}は請求額0円のため発行対象外です。`;
  return `${periodLabel}は請求済みです。`;
}

type DueRow = {
  clientId: string;
  clientName: string;
  cycleStartMonth: string;
  cycleEndMonth: string;
  category: BillingType;
};

export function renderInvoicesPage(root: HTMLElement) {
  const { clients, usageEntries, invoices, lateAdjustments, items } = store.getState();

  const clientsById = new Map(clients.map((client) => [client.id, client]));
  const compareRows = (a: { clientId: string }, b: { clientId: string }) =>
    compareCustomerNumbers(clientsById.get(a.clientId), clientsById.get(b.clientId), invoiceCustomerSort);
  const compareClients = (a: Client, b: Client) =>
    compareCustomerNumbers(a, b, invoiceCustomerSort) || a.kana.localeCompare(b.kana, 'ja');
  const compareDueRows = (a: DueRow, b: DueRow) => compareRows(a, b) || a.cycleEndMonth.localeCompare(b.cycleEndMonth);
  const compareInvoices = (a: Invoice, b: Invoice) => compareRows(a, b) || b.createdAt.localeCompare(a.createdAt);
  const allDueRows: DueRow[] = [];

  for (const client of clients) {
    if (client.paymentMethod === 'cash') continue; // 都度現金の方は自動請求対象に含めない
    const cycles = getClientCycles(client, usageEntries, invoices, referenceMonth);
    for (const cycle of cycles) {
      if (!cycle.isDue || cycle.combinedInvoice) continue;
      for (const category of ['insurance', 'private'] as const) {
        if (categoryInvoiceOf(cycle, category)) continue;
        if (!cycleCategoryHasData(cycle, category)) continue;
        allDueRows.push({
          clientId: client.id,
          clientName: client.name,
          cycleStartMonth: cycle.cycleStartMonth,
          cycleEndMonth: cycle.cycleEndMonth,
          category,
        });
      }
    }
  }

  // サイクルが締まった翌月(=請求月)ちょうどが基準月であるものだけを「今回分」とする。
  // 例: 7〜10月分は11月が請求月なので、基準月=11月の間だけ今回分として表示され、
  // 12月になる(基準月を進める)と「過去の未請求分」に回る。
  const isCurrent = (r: DueRow) => addMonths(r.cycleEndMonth, 1) === referenceMonth;
  const dueRows = allDueRows.filter(isCurrent).sort(compareDueRows);
  const pastDueRows = allDueRows.filter((r) => !isCurrent(r)).sort(compareDueRows);

  const listInvoices = invoices.filter((invoice) => invoice.totalAmount !== 0);
  const sortedInvoices = listInvoices.filter(matchesPaymentFilter).sort(compareInvoices);
  const visibleInvoiceIds = new Set(sortedInvoices.map((invoice) => invoice.id));
  for (const id of selectedInvoiceIds) if (!visibleInvoiceIds.has(id)) selectedInvoiceIds.delete(id);
  const invoiceIds = new Set(invoices.map((invoice) => invoice.id));
  for (const id of selectedInvoiceIds) if (!invoiceIds.has(id)) selectedInvoiceIds.delete(id);
  // 保存通知で再描画されても、移行を重複実行しない。
  queueMicrotask(() => { void issueExistingDrafts(); });

  root.innerHTML = `
    <div class="toolbar">
      <div class="page-subtitle">
        全利用者共通で3月・7月・11月始まりの4か月サイクルを自動集計します(例: 7〜10月分は11月請求)。
        基準月が請求月に達したサイクルが「請求対象」に表示されます。保険分・自費分は別々の請求書として作成されます。
      </div>
      <div class="toolbar-controls">
        <label>並び順 <select id="invoice-customer-sort">${customerSortOptions(invoiceCustomerSort, '従来の順番')}</select></label>
        <label>基準月</label>
        <input type="month" id="f-reference" value="${referenceMonth}" />
      </div>
    </div>

    <div class="card">
      <div class="toolbar">
        <h3 class="card-title" style="margin:0">請求対象(未請求) ${dueRows.length > 0 ? `<span class="badge badge-warning">${dueRows.length}件</span>` : ''}</h3>
        <button class="btn btn-sm btn-primary" id="btn-bulk-create" ${dueRows.length === 0 ? 'disabled' : ''}>選択した請求書をまとめて作成</button>
      </div>
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:24px"><input type="checkbox" id="f-select-all" ${dueRows.length === 0 ? 'disabled' : ''} /></th>
            <th>利用者</th>
            <th>区分</th>
            <th>請求対象期間</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="due-rows">
          ${
            dueRows.length === 0
              ? `<tr class="empty-row"><td colspan="5">基準月時点で新たに請求すべきサイクルはありません。</td></tr>`
              : dueRows
                  .map(
                    (r, idx) => `
              <tr>
                <td><input type="checkbox" class="js-due-check" data-index="${idx}" /></td>
                <td>${customerNumberLabel(clientsById.get(r.clientId))}${escapeHtml(r.clientName)}</td>
                <td>${BILLING_TYPE_LABELS[r.category]}</td>
                <td>${formatYmJapanese(r.cycleStartMonth)} 〜 ${formatYmJapanese(r.cycleEndMonth)}</td>
                <td class="actions-cell">
                  <button class="btn btn-sm btn-primary js-create" data-client="${r.clientId}" data-cycle="${r.cycleStartMonth}" data-category="${r.category}">請求書を作成</button>
                </td>
              </tr>
            `
                  )
                  .join('')
          }
        </tbody>
      </table>
      <details class="inv-detail-toggle" style="margin-top:16px">
        <summary>この一覧に表示されない利用者を確認</summary>
        <table class="data-table" style="margin-top:12px">
          <thead>
            <tr>
              <th>利用者</th>
              <th>状態</th>
            </tr>
          </thead>
          <tbody>
            ${
              clients.length === 0
                ? `<tr class="empty-row"><td colspan="2">利用者が登録されていません。</td></tr>`
                : [...clients]
                    .filter((c) => !dueRows.some((r) => r.clientId === c.id) && !pastDueRows.some((r) => r.clientId === c.id))
                    .sort(compareClients)
                    .map(
                      (c) => `
                <tr>
                  <td>${escapeHtml(c.name)}${c.status === 'active' ? '' : ' ' + clientStatusBadge(c.status)}</td>
                  <td>${escapeHtml(clientDueStatusLabel(c, usageEntries, invoices, referenceMonth))}</td>
                </tr>
              `
                    )
                    .join('')
            }
          </tbody>
        </table>
      </details>
    </div>

    <div class="card">
      <details ${pastDueRows.length > 0 ? 'open' : ''}>
        <summary style="cursor:pointer">
          <span class="card-title" style="display:inline">過去の未請求分 ${pastDueRows.length > 0 ? `<span class="badge badge-warning">${pastDueRows.length}件</span>` : ''}</span>
        </summary>
        <p class="page-subtitle" style="margin:12px 0">
          直近の対象期間より前に、締め済みなのにまだ請求書を作成していないサイクルです。導入前から利用中の方の場合、
          旧Excel等で既に請求済みのことも多いため、内容を確認してから作成してください。
        </p>
        <div class="toolbar">
          <div></div>
          <button class="btn btn-sm btn-primary" id="btn-bulk-create-past" ${pastDueRows.length === 0 ? 'disabled' : ''}>選択した請求書をまとめて作成</button>
        </div>
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:24px"><input type="checkbox" id="f-select-all-past" ${pastDueRows.length === 0 ? 'disabled' : ''} /></th>
              <th>利用者</th>
              <th>区分</th>
              <th>請求対象期間</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="past-due-rows">
            ${
              pastDueRows.length === 0
                ? `<tr class="empty-row"><td colspan="5">過去の未請求分はありません。</td></tr>`
                : pastDueRows
                    .map(
                      (r, idx) => `
              <tr>
                <td><input type="checkbox" class="js-due-check-past" data-index="${idx}" /></td>
                <td>${customerNumberLabel(clientsById.get(r.clientId))}${escapeHtml(r.clientName)}</td>
                <td>${BILLING_TYPE_LABELS[r.category]}</td>
                <td>${formatYmJapanese(r.cycleStartMonth)} 〜 ${formatYmJapanese(r.cycleEndMonth)}</td>
                <td class="actions-cell">
                  <button class="btn btn-sm btn-primary js-create" data-client="${r.clientId}" data-cycle="${r.cycleStartMonth}" data-category="${r.category}">請求書を作成</button>
                </td>
              </tr>
            `
                    )
                    .join('')
            }
          </tbody>
        </table>
      </details>
    </div>

    <div class="card">
      <h3 class="card-title">早期請求(途中解約など)</h3>
      <p class="page-subtitle" style="margin:0 0 12px">
        4か月そろう前に請求したい場合はここから作成できます。都度現金払いは「月次利用入力」から発行してください。
      </p>
      <div class="form-grid" style="grid-template-columns:280px;margin-bottom:12px">
        <div class="form-field">
          <label>利用者</label>
          <select id="f-early-client">
            <option value="">選択してください</option>
            ${clients.filter((client) => client.paymentMethod !== 'cash')
              .sort(compareClients)
              .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
              .join('')}
          </select>
        </div>
      </div>
      <table class="data-table">
        <thead>
          <tr>
            <th>対象期間</th>
            <th>区分</th>
            <th class="num">現在の金額</th>
            <th>状態</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="early-cycle-rows">
          <tr class="empty-row"><td colspan="5">利用者を選択してください。</td></tr>
        </tbody>
      </table>
    </div>

    <div class="card">
      <div class="toolbar">
        <h3 class="card-title" style="margin:0">月遅れ等の調整 ${lateAdjustments.length > 0 ? `<span class="badge badge-muted">${lateAdjustments.length}件</span>` : ''}</h3>
        <button class="btn btn-sm" id="btn-add-adjustment" ${clients.length === 0 ? 'disabled' : ''}>＋ 調整を追加</button>
      </div>
      <p class="page-subtitle" style="margin:0 0 12px">
        過去の提供月の実績を後日追加する場合の入力です。指定した「計上する請求月」を含む請求サイクルの請求書作成時にまとめて反映されます。
      </p>
      <table class="data-table">
        <thead>
          <tr>
            <th>利用者</th>
            <th>区分</th>
            <th>本来の提供月</th>
            <th>計上する請求月</th>
            <th>理由</th>
            <th>品目</th>
            <th class="num">金額</th>
            <th>状態</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="adjustment-rows">
          ${
            lateAdjustments.length === 0
              ? `<tr class="empty-row"><td colspan="9">調整はまだありません。</td></tr>`
              : [...lateAdjustments]
                  .sort((a, b) => compareRows(a, b) || b.createdAt.localeCompare(a.createdAt))
                  .map((a) => adjustmentRowHtml(a, clients, invoices))
                  .join('')
          }
        </tbody>
      </table>
    </div>

    <div class="card">
      <div class="toolbar-controls" style="margin-bottom:12px" aria-label="請求書の一覧切り替え">
        <button type="button" class="btn${invoicePaymentFilter === 'unpaid' ? ' btn-primary' : ''}" data-payment-list="unpaid" aria-pressed="${invoicePaymentFilter === 'unpaid'}">請求書一覧（未入金） ${listInvoices.filter((invoice) => !invoice.paidDate).length}件</button>
        <button type="button" class="btn${invoicePaymentFilter === 'paid' ? ' btn-primary' : ''}" data-payment-list="paid" aria-pressed="${invoicePaymentFilter === 'paid'}">入金済み一覧 ${listInvoices.filter((invoice) => !!invoice.paidDate).length}件</button>
      </div>
      <h3 class="card-title">${invoicePaymentFilter === 'paid' ? '入金済み一覧' : '請求書一覧（未入金）'}</h3>
      <p style="font-size:13px">${sortedInvoices.length}件表示</p>
      <div class="toolbar-controls" style="flex-wrap:wrap;margin-bottom:12px">
        <button class="btn btn-sm" id="btn-print-all">すべて印刷</button>
        <button class="btn btn-sm" id="btn-print-unpaid">未入金のみ印刷</button>
        <button class="btn btn-sm" id="btn-print-paid">入金済みのみ印刷</button>
        <button class="btn btn-sm btn-primary" id="btn-print-selected">選択した請求書を印刷</button>
        <label>入金日 <input type="date" id="f-bulk-paid-date" value="${escapeHtml(selectedPaymentDate)}" required /></label>
        <button class="btn btn-sm btn-primary" id="btn-paid-selected">選択した請求書を入金済みにする</button>
        <span id="invoice-selection-count" style="font-size:13px"></span>
      </div>
      <p style="font-size:12px;color:var(--color-text-muted)">この一覧の発行済み請求書が印刷対象です。請求書ごとにA4・1ページで印刷します。</p>
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:24px"><input type="checkbox" id="f-select-all-invoices" aria-label="請求書をすべて選択" /></th>
            <th>請求書番号</th>
            <th>利用者</th>
            <th>区分</th>
            <th>対象期間</th>
            <th class="num">請求金額</th>
            <th>状態</th>
            <th>入金</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="invoice-rows">
          ${
            sortedInvoices.length === 0
              ? `<tr class="empty-row"><td colspan="9">${invoicePaymentFilter === 'paid' ? '入金済みの請求書はありません。' : '未入金の請求書はありません。'}</td></tr>`
              : sortedInvoices.map(invoiceRowHtml).join('')
          }
        </tbody>
      </table>
    </div>
  `;

  root.querySelectorAll<HTMLButtonElement>('[data-payment-list]').forEach((button) => {
    button.addEventListener('click', () => {
      const value = button.dataset.paymentList;
      if (value !== 'unpaid' && value !== 'paid') return;
      invoicePaymentFilter = value;
      selectedInvoiceIds.clear();
      renderInvoicesPage(root);
    });
  });
  root.querySelector('#invoice-customer-sort')?.addEventListener('change', (event) => {
    invoiceCustomerSort = (event.target as HTMLSelectElement).value as CustomerSort;
    renderInvoicesPage(root);
  });
  root.querySelector('#f-reference')?.addEventListener('change', (e) => {
    const v = (e.target as HTMLInputElement).value;
    if (v) {
      referenceMonth = v;
      renderInvoicesPage(root);
    }
  });

  const issuingCycles = new Set<string>();
  async function createInvoiceForCycle(
    clientId: string,
    cycleStartMonth: string,
    farReference: string,
    category: BillingType,
    navigateAfter = true,
    billingTiming: 'regular' | 'early' = 'regular'
  ): Promise<Invoice | null> {
    const { clients, usageEntries, invoices, lateAdjustments, items } = store.getState();
    const client = clients.find((c) => c.id === clientId);
    if (!client || client.paymentMethod === 'cash') return null;
    const cycles = getClientCycles(client, usageEntries, invoices, farReference);
    const cycle = cycles.find((c) => c.cycleStartMonth === cycleStartMonth);
    if (!cycle || cycle.combinedInvoice || categoryInvoiceOf(cycle, category)) return null;
    if (invoices.some((invoice) => invoice.clientId === clientId &&
        invoice.cycleStartMonth === invoice.cycleEndMonth &&
        cycle.cycleStartMonth <= invoice.cycleStartMonth && cycle.cycleEndMonth >= invoice.cycleEndMonth)) {
      await showAlert('対象期間に発行済みの月次請求書があります。重複するため、4か月分の請求書は発行できません。');
      return null;
    }
    const key = `${clientId}:${cycleStartMonth}:${category}`;
    if (issuingCycles.has(key)) return null;
    issuingCycles.add(key);
    try {
      const detailsFor = (ending?: EndingSelection) => {
        const state = store.getState();
        return buildInvoiceMonths(cycle, state.usageEntries, state.lateAdjustments, state.items, category, {
          endingCharge: ending?.charge,
          endingMonth: ending?.month,
          excludedMonths: endingChargeMonths(state.invoices, clientId, category),
        });
      };
      const nextMonth = addMonths(cycle.cycleEndMonth, 1);
      const ending = navigateAfter ? await chooseEndingCharge(
        `${client.name}さんの${BILLING_TYPE_LABELS[category]}の請求書`,
        billingTiming === 'early' ? [...cycle.months, nextMonth] : [nextMonth],
        detailsFor,
      ) : undefined;
      if (ending === false) return null;
      const details = detailsFor(ending);
      if (ending) {
        const existing = await store.fetchBillableInvoicesForMonth(clientId, ending.month);
        if (existing.some((invoice) => invoice.billingCategory === category || invoice.billingCategory === 'combined')) {
          await showAlert('終了月を含む請求書が発行済みのため、追加できません。');
          return null;
        }
        if (!details.months.find((month) => month.endingCharge)?.subtotal ||
            JSON.stringify(detailsFor(ending)) !== JSON.stringify(details)) {
          await showAlert('終了月の請求内容を確認して、もう一度操作してください。');
          return null;
        }
      }
      if (details.totalAmount === 0 || store.getState().invoices.some((invoice) =>
        invoice.clientId === clientId && invoice.cycleStartMonth === cycleStartMonth &&
        (invoice.billingCategory === category || invoice.billingCategory === 'combined'))) return null;
      const invoice: Invoice = {
        id: newId(),
        invoiceNo: store.nextInvoiceNo(),
        clientId,
        cycleStartMonth: cycle.cycleStartMonth,
        cycleEndMonth: ending && ending.month < cycle.cycleEndMonth ? ending.month : cycle.cycleEndMonth,
        ...details,
        billingCategory: category,
        status: 'issued',
        billingTiming,
        issuedDate: billingTiming === 'early' ? todayIso() : `${addMonths(cycle.cycleEndMonth, 1)}-10`,
        paidDate: null,
        createdAt: new Date().toISOString(),
      };
      if (!await store.saveInvoice(invoice)) {
        await showAlert('請求書の保存に失敗しました。通信状態を確認し、再読み込みしてください。');
        return null;
      }
      if (navigateAfter) navigate(`invoices/${invoice.id}`);
      return invoice;
    } catch (error) {
      console.error(error);
      await showAlert('請求書を確認できませんでした。もう一度お試しください。');
      return null;
    } finally {
      issuingCycles.delete(key);
    }
  }

  function wireDueSection(
    rowsElId: string,
    checkClass: string,
    selectAllId: string,
    bulkBtnId: string,
    rows: DueRow[]
  ) {
    root.querySelector(`#${rowsElId}`)?.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('.js-create') as HTMLElement | null;
      if (!btn) return;
      await createInvoiceForCycle(
        btn.dataset.client!,
        btn.dataset.cycle!,
        referenceMonth,
        btn.dataset.category as BillingType
      );
    });

    const selectAllCheckbox = root.querySelector(`#${selectAllId}`) as HTMLInputElement | null;
    selectAllCheckbox?.addEventListener('change', () => {
      root.querySelectorAll(`.${checkClass}`).forEach((el) => {
        (el as HTMLInputElement).checked = selectAllCheckbox.checked;
      });
    });

    root.querySelector(`#${bulkBtnId}`)?.addEventListener('click', async () => {
      const checked = Array.from(root.querySelectorAll(`.${checkClass}:checked`)) as HTMLInputElement[];
      if (checked.length === 0) {
        await showAlert('請求書を作成する行にチェックを入れてください。');
        return;
      }
      if (!(await showConfirm(`選択した${checked.length}件の請求書をまとめて作成します。よろしいですか?`))) return;
      let created = 0;
      for (const cb of checked) {
        const row = rows[Number(cb.dataset.index)];
        if (!row) continue;
        const invoice = await createInvoiceForCycle(row.clientId, row.cycleStartMonth, referenceMonth, row.category, false);
        if (invoice) created++;
      }
      await showAlert(`${created}件の請求書を発行済みで作成しました。内容は「請求書一覧」から確認できます。`);
      renderInvoicesPage(root);
    });
  }

  wireDueSection('due-rows', 'js-due-check', 'f-select-all', 'btn-bulk-create', dueRows);
  wireDueSection('past-due-rows', 'js-due-check-past', 'f-select-all-past', 'btn-bulk-create-past', pastDueRows);

  const earlyClientSelect = root.querySelector('#f-early-client') as HTMLSelectElement;
  const earlyCycleRows = root.querySelector('#early-cycle-rows') as HTMLElement;
  const todayMonth = currentYearMonth();

  function renderEarlyCycleRows() {
    const clientId = earlyClientSelect.value;
    if (!clientId) {
      earlyCycleRows.innerHTML = `<tr class="empty-row"><td colspan="5">利用者を選択してください。</td></tr>`;
      return;
    }
    const client = clients.find((c) => c.id === clientId);
    if (!client) return;
    // 今日時点までの実績があるサイクルのみ対象(未来の空サイクルは表示しない)
    const cycles = getClientCycles(client, usageEntries, invoices, todayMonth).filter((c) => !c.combinedInvoice);
    type Row = { cycle: BillingCycle; category: BillingType };
    const rows: Row[] = [];
    for (const cycle of cycles) {
      for (const category of ['insurance', 'private'] as const) {
        if (categoryInvoiceOf(cycle, category)) continue;
        if (!cycleCategoryHasData(cycle, category)) continue;
        rows.push({ cycle, category });
      }
    }
    if (rows.length === 0) {
      earlyCycleRows.innerHTML = `<tr class="empty-row"><td colspan="5">未請求のサイクルはありません。先に「月次利用入力」で利用状況を入力してください。</td></tr>`;
      return;
    }
    earlyCycleRows.innerHTML = rows
      .map(({ cycle, category }) => {
        const preview = buildInvoiceMonths(cycle, usageEntries, lateAdjustments, items, category, { excludedMonths: endingChargeMonths(invoices, cycle.clientId, category) });
        const statusBadge = cycle.isDue
          ? '<span class="badge badge-warning">締め済み(通常の請求対象)</span>'
          : '<span class="badge badge-muted">進行中(早期請求)</span>';
        return `
          <tr>
            <td>${formatYmJapanese(cycle.cycleStartMonth)} 〜 ${formatYmJapanese(cycle.cycleEndMonth)}</td>
            <td>${BILLING_TYPE_LABELS[category]}</td>
            <td class="num">${formatYen(preview.totalAmount)}</td>
            <td>${statusBadge}</td>
            <td class="actions-cell">
              <button class="btn btn-sm btn-primary js-create-early" data-cycle="${cycle.cycleStartMonth}" data-category="${category}">この期間で請求書を作成</button>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  earlyClientSelect?.addEventListener('change', renderEarlyCycleRows);
  earlyCycleRows?.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('.js-create-early') as HTMLElement | null;
    if (!btn) return;
    const cycleStartMonth = btn.dataset.cycle!;
    const category = btn.dataset.category as BillingType;
    await createInvoiceForCycle(earlyClientSelect.value, cycleStartMonth, todayMonth, category, true, 'early');
  });

  root.querySelector('#invoice-rows')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('.js-view') as HTMLElement | null;
    if (!btn) return;
    navigate(`invoices/${btn.dataset.id}`);
  });

  const printModes: PrintInvoiceMode[] = ['all', 'unpaid', 'paid', 'selected'];
  function updateInvoiceSelection() {
    const dateInput = root.querySelector<HTMLInputElement>('#f-bulk-paid-date');
    if (dateInput) dateInput.disabled = markingSelectedPaid;
    const paidButton = root.querySelector<HTMLButtonElement>('#btn-paid-selected');
    if (paidButton) {
      paidButton.disabled = markingSelectedPaid || !store.getState().invoices.some((invoice) =>
        selectedInvoiceIds.has(invoice.id) && invoice.status === 'issued' && invoice.totalAmount !== 0 && !invoice.paidDate);
      paidButton.textContent = markingSelectedPaid ? '入金を登録中…' : '選択した請求書を入金済みにする';
    }
    const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>('.js-invoice-check:not(:disabled)'));
    const selected = checkboxes.filter((checkbox) => checkbox.checked).length;
    const all = root.querySelector<HTMLInputElement>('#f-select-all-invoices');
    if (all) {
      all.checked = checkboxes.length > 0 && selected === checkboxes.length;
      all.indeterminate = selected > 0 && selected < checkboxes.length;
      all.disabled = !checkboxes.length;
    }
    const label = root.querySelector('#invoice-selection-count');
    if (label) label.textContent = `${selected}件選択中`;
    for (const mode of printModes) {
      const button = root.querySelector<HTMLButtonElement>(`#btn-print-${mode}`);
      if (button) button.disabled = !invoicesForPrinting(sortedInvoices, mode).length;
    }
  }
  root.querySelector('#f-select-all-invoices')?.addEventListener('change', (event) => {
    const checked = (event.target as HTMLInputElement).checked;
    root.querySelectorAll<HTMLInputElement>('.js-invoice-check:not(:disabled)').forEach((checkbox) => {
      checkbox.checked = checked;
      if (checked) selectedInvoiceIds.add(checkbox.dataset.id!);
      else selectedInvoiceIds.delete(checkbox.dataset.id!);
    });
    updateInvoiceSelection();
  });
  root.querySelector('#invoice-rows')?.addEventListener('change', (event) => {
    const checkbox = event.target as HTMLInputElement;
    if (!checkbox.matches('.js-invoice-check')) return;
    if (checkbox.checked) selectedInvoiceIds.add(checkbox.dataset.id!);
    else selectedInvoiceIds.delete(checkbox.dataset.id!);
    updateInvoiceSelection();
  });
  for (const mode of printModes) {
    root.querySelector(`#btn-print-${mode}`)?.addEventListener('click', async () => {
      const current = store.getState().invoices.filter(matchesPaymentFilter).sort(compareInvoices);
      const targets = invoicesForPrinting(current, mode);
      if (!targets.length) {
        await showAlert('印刷対象の請求書がありません。');
        return;
      }
      try { await printInvoiceBatch(targets); }
      catch { await showAlert('印刷画面を開けませんでした。もう一度お試しください。'); }
    });
  }
  root.querySelector('#f-bulk-paid-date')?.addEventListener('change', (event) => {
    selectedPaymentDate = (event.target as HTMLInputElement).value;
  });
  root.querySelector('#btn-paid-selected')?.addEventListener('click', async () => {
    if (markingSelectedPaid) return;
    const dateInput = root.querySelector<HTMLInputElement>('#f-bulk-paid-date');
    if (!dateInput?.value || !dateInput.checkValidity()) {
      await showAlert('入金日を選択してください。');
      return;
    }
    const paidDate = dateInput.value;
    selectedPaymentDate = paidDate;
    const targets = store.getState().invoices.filter((invoice) =>
      selectedInvoiceIds.has(invoice.id) && invoice.status === 'issued' && invoice.totalAmount !== 0 && !invoice.paidDate);
    if (!targets.length) return;
    markingSelectedPaid = true;
    updateInvoiceSelection();
    try {
      const total = targets.reduce((sum, invoice) => sum + invoice.totalAmount, 0);
      if (!await showConfirm(`選択した未入金の請求書 ${targets.length}件（合計 ${formatYen(total)}）を入金済みにしますか？\n入金日：${formatDateJapanese(paidDate)}\nすでに入金済みの請求書は変更しません。`, '入金の一括登録')) return;
      const updatedIds = await store.markInvoicesPaid(targets.map((invoice) => invoice.id), paidDate);
      for (const id of updatedIds) selectedInvoiceIds.delete(id);
      const remaining = targets.length - updatedIds.length;
      await showAlert(remaining
        ? `${updatedIds.length}件を入金済みにしました。残り${remaining}件は更新されていません。再読み込みして入金状況を確認してください。`
        : `${updatedIds.length}件を入金済みにしました。`);
    } finally {
      markingSelectedPaid = false;
      renderInvoicesPage(root);
    }
  });
  updateInvoiceSelection();

  root.querySelector('#btn-add-adjustment')?.addEventListener('click', () => {
    if (clients.length === 0) return;
    openAdjustmentModal(clients);
  });

  root.querySelector('#adjustment-rows')?.addEventListener('click', async (e) => {
    const target = e.target as HTMLElement;
    const id = target.getAttribute('data-id');
    if (!id) return;
    if (target.classList.contains('js-edit-adjustment')) {
      const adj = store.getState().lateAdjustments.find((a) => a.id === id);
      if (adj) openAdjustmentModal(clients, adj);
    } else if (target.classList.contains('js-delete-adjustment')) {
      if (await showConfirm('この調整を削除します。よろしいですか?')) {
        store.deleteLateAdjustment(id);
      }
    }
  });
}

function adjustmentRowHtml(a: LateAdjustment, clients: Client[], invoices: Invoice[]): string {
  const client = clients.find((c) => c.id === a.clientId);
  const alreadyInvoiced = invoices.some(
    (inv) =>
      inv.clientId === a.clientId &&
      inv.cycleStartMonth <= a.billedYearMonth && inv.cycleEndMonth >= a.billedYearMonth &&
      (inv.billingCategory === a.billingType || inv.billingCategory === 'combined')
  );
  return `
    <tr>
      <td>${customerNumberLabel(client)}${escapeHtml(client?.name ?? '(削除済み)')}</td>
      <td>${BILLING_TYPE_LABELS[a.billingType]}</td>
      <td>${formatYmJapanese(a.originalYearMonth)}</td>
      <td>${formatYmJapanese(a.billedYearMonth)}</td>
      <td>${escapeHtml(a.reason)}</td>
      <td>${escapeHtml(a.itemName)}</td>
      <td class="num">${formatYen(a.amount)}</td>
      <td>${alreadyInvoiced ? '<span class="badge badge-success">請求済み</span>' : '<span class="badge badge-warning">未請求</span>'}</td>
      <td class="actions-cell">
        <button class="btn-link js-edit-adjustment" data-id="${a.id}">編集</button>
        <button class="btn-link js-delete-adjustment" data-id="${a.id}" style="color:#dc2626">削除</button>
      </td>
    </tr>
  `;
}

function openAdjustmentModal(clients: Client[], existing?: LateAdjustment) {
  const isEdit = !!existing;
  const { box, close } = openModal(isEdit ? '月遅れ等調整の編集' : '月遅れ等調整の追加');

  const a: LateAdjustment = existing ?? {
    id: newId(),
    clientId: clients[0].id,
    originalYearMonth: currentYearMonth(),
    billedYearMonth: currentYearMonth(),
    reason: '暫定利用による月遅れ請求',
    billingType: 'insurance',
    itemName: '',
    quantity: 1,
    unitPrice: 0,
    amount: 0,
    taxCategory: 'nontaxable',
    note: '',
    createdAt: new Date().toISOString(),
  };

  box.insertAdjacentHTML(
    'beforeend',
    `
    <div class="form-grid">
      <div class="form-field full">
        <label>利用者 *</label>
        <select id="f-client">
          ${clients.map((c) => `<option value="${c.id}" ${c.id === a.clientId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label>区分 *</label>
        <select id="f-billing-type">
          <option value="insurance" ${a.billingType === 'insurance' ? 'selected' : ''}>保険分</option>
          <option value="private" ${a.billingType === 'private' ? 'selected' : ''}>自費分</option>
        </select>
      </div>
      <div class="form-field">
        <label>本来の提供月 *</label>
        <input type="month" id="f-original-month" value="${a.originalYearMonth}" />
      </div>
      <div class="form-field">
        <label>計上する請求月 *</label>
        <input type="month" id="f-billed-month" value="${a.billedYearMonth}" />
      </div>
      <div class="form-field full">
        <label>理由</label>
        <input type="text" id="f-reason" placeholder="例: 暫定利用による月遅れ請求、返戻等による再請求、過誤による返金" value="${escapeHtml(a.reason)}" />
      </div>
      <div class="form-field full">
        <label>品目名 *</label>
        <input type="text" id="f-item-name" value="${escapeHtml(a.itemName)}" />
      </div>
      <div class="form-field">
        <label>数量</label>
        <input type="number" id="f-quantity" step="0.5" value="${a.quantity}" />
      </div>
      <div class="form-field">
        <label>単価(円)</label>
        <input type="number" id="f-unit-price" step="1" value="${a.unitPrice}" />
      </div>
      <div class="form-field">
        <label>税区分</label>
        <select id="f-tax">
          <option value="nontaxable" ${a.taxCategory === 'nontaxable' ? 'selected' : ''}>非課税</option>
          <option value="taxable" ${a.taxCategory === 'taxable' ? 'selected' : ''}>課税</option>
        </select>
      </div>
      <div class="form-field">
        <label>金額(円、返金はマイナス)</label>
        <input type="number" id="f-amount" step="1" value="${a.quantity * a.unitPrice}" />
      </div>
      <div class="form-field full">
        <label>備考</label>
        <textarea id="f-note">${escapeHtml(a.note)}</textarea>
      </div>
    </div>
    <p style="color:var(--color-text-muted);font-size:12px;margin-top:8px">
      ※ 金額欄は数量×単価で自動計算されますが、直接書き換えることもできます。区分は、この調整をどちらの請求書(保険分/自費分)に計上するかを選択してください。
    </p>
    <div class="form-actions">
      <button class="btn" id="btn-cancel">キャンセル</button>
      <button class="btn btn-primary" id="btn-save">保存</button>
    </div>
  `
  );

  const qtyInput = box.querySelector('#f-quantity') as HTMLInputElement;
  const priceInput = box.querySelector('#f-unit-price') as HTMLInputElement;
  const amountInput = box.querySelector('#f-amount') as HTMLInputElement;
  const syncAmount = () => {
    amountInput.value = String(Number(qtyInput.value || 0) * Number(priceInput.value || 0));
  };
  qtyInput.addEventListener('input', syncAmount);
  priceInput.addEventListener('input', syncAmount);

  box.querySelector('#btn-cancel')?.addEventListener('click', close);
  box.querySelector('#btn-save')?.addEventListener('click', async () => {
    const originalYearMonth = (box.querySelector('#f-original-month') as HTMLInputElement).value;
    const billedYearMonth = (box.querySelector('#f-billed-month') as HTMLInputElement).value;
    const itemName = (box.querySelector('#f-item-name') as HTMLInputElement).value.trim();
    if (!isValidYearMonth(originalYearMonth) || !isValidYearMonth(billedYearMonth)) {
      await showAlert('提供月と計上する請求月を選択してください。');
      return;
    }
    if (!itemName) {
      await showAlert('品目名を入力してください。');
      return;
    }
    const updated: LateAdjustment = {
      ...a,
      clientId: (box.querySelector('#f-client') as HTMLSelectElement).value,
      billingType: (box.querySelector('#f-billing-type') as HTMLSelectElement).value as BillingType,
      originalYearMonth,
      billedYearMonth,
      reason: (box.querySelector('#f-reason') as HTMLInputElement).value.trim(),
      itemName,
      quantity: Number(qtyInput.value) || 0,
      unitPrice: Number(priceInput.value) || 0,
      amount: Number(amountInput.value) || 0,
      taxCategory: (box.querySelector('#f-tax') as HTMLSelectElement).value as TaxCategory,
      note: (box.querySelector('#f-note') as HTMLTextAreaElement).value.trim(),
    };
    store.upsertLateAdjustment(updated);
    close();
  });
}

function customerNumberLabel(client?: Client): string {
  return client?.customerNumber ? `<span class="badge badge-muted" style="margin-right:6px">${escapeHtml(client.customerNumber)}</span>` : '';
}

function invoiceCategoryLabel(inv: Invoice): string {
  return inv.cycleStartMonth === inv.cycleEndMonth && inv.billingCategory === 'combined'
    ? '都度現金'
    : INVOICE_BILLING_CATEGORY_LABELS[inv.billingCategory];
}

function invoiceRowHtml(inv: Invoice): string {
  const client = store.getState().clients.find((c) => c.id === inv.clientId);
  const statusBadge = inv.totalAmount === 0
    ? '<span class="badge badge-muted">0円・発行対象外</span>'
    : inv.status === 'issued'
      ? `<span class="badge badge-success">発行済み(${formatDateJapanese(invoiceIssueDate(inv))})</span>`
      : `<span class="badge badge-warning">発行処理中</span>`;
  const paidBadge = inv.paidDate
    ? `<span class="badge badge-success">入金済み(${formatDateJapanese(inv.paidDate)})</span>`
    : `<span class="badge badge-muted">未入金</span>`;
  return `
    <tr>
      <td><input type="checkbox" class="js-invoice-check" data-id="${escapeHtml(inv.id)}" aria-label="${escapeHtml(client?.name ?? '削除済み利用者')}の${invoiceCategoryLabel(inv)}請求書を選択" ${selectedInvoiceIds.has(inv.id) ? 'checked' : ''} ${inv.status !== 'issued' || inv.totalAmount === 0 ? 'disabled' : ''} /></td>
      <td>${inv.invoiceNo ? escapeHtml(inv.invoiceNo) : '-'}</td>
      <td>${customerNumberLabel(client)}${escapeHtml(client?.name ?? '(削除済み)')}</td>
      <td>${invoiceCategoryLabel(inv)}</td>
      <td>${formatYmJapanese(inv.cycleStartMonth)}${inv.cycleStartMonth !== inv.cycleEndMonth ? ` 〜 ${formatYmJapanese(inv.cycleEndMonth)}` : '分'}</td>
      <td class="num">${formatYen(inv.totalAmount)}</td>
      <td>${statusBadge}</td>
      <td>${paidBadge}</td>
      <td class="actions-cell">
        <button class="btn-link js-view" data-id="${inv.id}">表示</button>
      </td>
    </tr>
  `;
}

function invoiceSheetHtml(invoice: Invoice): string {
  const client = store.getState().clients.find((c) => c.id === invoice.clientId);
  const company = store.getState().company;

  const early = isEarlyInvoice(invoice);
  const displayMonths = invoiceDisplayMonths(invoice).filter((month) => !month.endingRemoved);
  const issueDate = invoiceIssueDate(invoice);
  const debitDates = invoiceDebitDates(invoice);
  const issueDateLabel = formatDateJapanese(issueDate);
  const ratioLabel = client ? COMPACT_COPAY_LABELS[client.copayRatio] : '';
  // 都度現金や旧形式の合算請求書は、請求書全体の区分だけでは自費を判定できない。
  const itemCategories = new Map<string, Set<BillingType>>();
  if (invoice.billingCategory === 'combined') {
    for (const item of store.getState().items) {
      const categories = itemCategories.get(item.name) ?? new Set<BillingType>();
      categories.add(item.billingType);
      itemCategories.set(item.name, categories);
    }
  }
  const categoryOf = (itemName: string) => {
    if (invoice.billingCategory !== 'combined') return invoice.billingCategory;
    const categories = itemCategories.get(itemName);
    return categories?.size === 1 ? [...categories][0] : undefined;
  };
  const billedLines = [...displayMonths.flatMap((month) => month.lines), ...invoice.adjustments]
    .filter((line) => line.amount !== 0);
  const privateOnly = invoice.billingCategory === 'private' ||
    (invoice.billingCategory === 'combined' && billedLines.length > 0 &&
      billedLines.every((line) => categoryOf(line.itemName) === 'private'));
  const monthRows = displayMonths.map((month, idx) => {
    if (privateOnly) return monthRowHtml(month, idx, '自費');
    if (invoice.billingCategory === 'insurance') return monthRowHtml(month, idx, ratioLabel);
    const categories = new Set(month.lines.filter((line) => line.amount !== 0).map((line) => categoryOf(line.itemName)));
    const label = categories.has('private')
      ? (categories.has('insurance') ? '保険・自費' : '自費')
      : categories.has('insurance') ? ratioLabel : '';
    return monthRowHtml(month, idx, label);
  }).join('');
  const adjustmentRows = invoice.adjustments.map((line) =>
    adjustmentRowHtmlForTable(line, categoryOf(line.itemName) === 'private' ? '自費' : '')).join('');

  return `
    <div class="invoice-sheet" id="invoice-sheet">
      <h2 class="inv-title">請求書${invoice.billingCategory !== 'combined' ? `<span class="inv-category-badge">(${INVOICE_BILLING_CATEGORY_LABELS[invoice.billingCategory]})</span>` : ''}</h2>
      <div class="inv-header-row">
        <div class="inv-recipient">
          <div class="inv-client-line">${escapeHtml(client?.name ?? '')}<span class="inv-sama">様</span></div>
        </div>
        <div class="inv-meta">
          <div>発行日: ${issueDateLabel}</div>
          <div class="inv-company-signature">
            <div class="inv-company-details">
              <div>${escapeHtml(company.address)}</div>
              <div class="inv-company-name">${escapeHtml(company.companyName)}</div>
            </div>
            ${isSealDataUrl(company.sealDataUrl) ? `<img class="inv-company-seal" src="${company.sealDataUrl}" alt="社印" />` : ''}
          </div>
          ${company.phone.trim() ? `<div>TEL: ${escapeHtml(company.phone.trim())}</div>` : ''}
          ${company.fax.trim() ? `<div>FAX: ${escapeHtml(company.fax.trim())}</div>` : ''}
        </div>
      </div>

      <p class="inv-lead">下記のとおり御請求申し上げます。</p>

      <div class="invoice-total-box">
        <span class="label">請求合計金額</span>
        <span class="amount">${formatYen(invoice.totalAmount)}</span>
        <span class="suffix">（税込）</span>
      </div>

      <table class="data-table inv-table">
        <thead>
          <tr>
            <th></th>
            <th>負担割合</th>
            <th class="num">非課税分</th>
            <th class="num">課税分</th>
            <th class="num">月別合計金額</th>
            <th>備考</th>
          </tr>
        </thead>
        <tbody>
          ${monthRows}
          ${adjustmentRows}
          <tr class="inv-total-row">
            <td>合計</td>
            <td></td>
            <td class="num">${formatYen(invoice.nonTaxableTotal)}</td>
            <td class="num">${formatYen(invoice.taxableTotal)}</td>
            <td class="num">${formatYen(invoice.totalAmount)}</td>
            <td></td>
          </tr>
        </tbody>
      </table>

      ${company.bankInfo.trim() || !early ? `<div class="inv-payment-row">
          ${company.bankInfo.trim() ? `<div class="inv-bank"><div class="inv-bank-details">${escapeHtml(company.bankInfo.trim())}</div></div>` : ''}
      ${early ? '' : `<div class="inv-debit-dates">
        <div><span>引落日</span><strong>${formatDateJapanese(debitDates.current)}</strong></div>
        <div><span>次回引落日</span><strong>${formatDateJapanese(debitDates.next)}</strong></div>
      </div>`}
      </div>` : ''}
      <p class="inv-footer">ご不明な点等ございましたら、ご連絡頂きますようお願い致します。</p>

      <details class="inv-detail-toggle no-print">
        <summary>品目明細を表示(社内確認用・印刷されません)</summary>
        ${invoice.months.filter((month) => !month.endingRemoved).map(monthDetailBlockHtml).join('')}
        ${invoice.adjustments.length > 0 ? adjustmentsDetailBlockHtml(invoice.adjustments) : ''}
      </details>
    </div>
  `;
}

const addingEndingMonth = new Set<string>();
const reissuingInvoiceIds = new Set<string>();

export function renderInvoiceDetailPage(root: HTMLElement, invoiceId: string) {
  const invoice = store.getState().invoices.find((i) => i.id === invoiceId);
  if (!invoice) {
    root.innerHTML = `<div class="card">請求書が見つかりません。<button class="btn" id="btn-back">請求書一覧に戻る</button></div>`;
    root.querySelector('#btn-back')?.addEventListener('click', () => navigate('invoices'));
    return;
  }
  queueMicrotask(() => { void issueExistingDrafts(); });
  const early = isEarlyInvoice(invoice);
  const issueDate = invoiceIssueDate(invoice);

  root.innerHTML = `
    <div class="invoice-actions no-print">
      <button class="btn" id="btn-back">← 一覧に戻る</button>
      <div style="flex:1"></div>
      ${
        invoice.paidDate
          ? `<span class="badge badge-success" style="align-self:center">入金済み(${formatDateJapanese(invoice.paidDate)})</span>
             <button class="btn" id="btn-unpaid">未入金に戻す</button>`
          : `<button class="btn btn-primary" id="btn-paid">入金済みにする</button>`
      }
      ${early ? `<label style="align-self:center">発行日 <input type="date" id="f-issued-date" value="${issueDate}" required /></label>` : ''}
      ${!invoice.months.some((month) => month.endingCharge)
        ? '<button class="btn" id="btn-append-ending">終了月分を追加</button>'
        : '<button class="btn" id="btn-remove-ending">終了月分を取り消す</button>'}
      <button class="btn" id="btn-reissue-invoice">最新の金額で再発行</button>
      <button class="btn btn-danger" id="btn-delete-invoice">請求書を削除</button>
      <button class="btn" id="btn-print" ${invoice.totalAmount === 0 ? 'disabled' : ''}>🖨 印刷</button>
    </div>
    <p class="no-print" style="color:var(--color-text-muted);font-size:12px;margin:-10px 0 16px;text-align:right">
      印刷ボタンで画面が変わらない場合は、キーボードの Ctrl+P(Macは⌘+P)をお試しください。
    </p>
    ${invoiceSheetHtml(invoice)}
  `;

  root.querySelector('#f-issued-date')?.addEventListener('change', async (event) => {
    const input = event.target as HTMLInputElement;
    if (!input.value || !input.checkValidity()) {
      input.value = issueDate;
      await showAlert('発行日を選択してください。');
      return;
    }
    const current = store.getState().invoices.find((entry) => entry.id === invoiceId);
    if (!current) return;
    const saved = await store.saveInvoice({ ...current, billingTiming: 'early', issuedDate: input.value });
    if (!saved) await showAlert('発行日の保存に失敗しました。再度お試しください。');
  });
  root.querySelector('#btn-back')?.addEventListener('click', () => navigate('invoices'));
  root.querySelector('#btn-reissue-invoice')?.addEventListener('click', async () => {
    if (reissuingInvoiceIds.has(invoiceId) || addingEndingMonth.has(invoiceId)) return;
    reissuingInvoiceIds.add(invoiceId);
    const button = root.querySelector<HTMLButtonElement>('#btn-reissue-invoice');
    if (button) button.disabled = true;
    try {
      const snapshot = await store.fetchInvoiceReissueState();
      const current = snapshot.invoices.find((entry) => entry.id === invoiceId);
      if (!current) {
        await showAlert('請求書が見つかりません。再読み込みして確認してください。');
        return;
      }
      if (current.paidDate) {
        await showAlert('入金済みの請求書は金額を変更できません。入金状況を確認し、必要に応じて「未入金に戻す」から操作してください。');
        return;
      }
      const rebuilt = recalculateInvoice(current, snapshot.usageEntries, snapshot.lateAdjustments, snapshot.items);
      const updated = { ...rebuilt, status: 'issued' as const };
      if (updated.totalAmount === 0) {
        await showAlert('最新の請求額は0円のため再発行できません。月次利用入力の保存内容を確認してください。');
        return;
      }
      if (!await showConfirm(`保存済みの利用内容で請求書を再発行しますか？\n変更前：${formatYen(current.totalAmount)}\n変更後：${formatYen(updated.totalAmount)}\n請求書番号・発行日・備考は引き継ぎます。\n未保存の入力は反映されません。`, '請求書の再発行')) return;
      const latest = await store.fetchInvoiceReissueState();
      const latestInvoice = latest.invoices.find((entry) => entry.id === invoiceId);
      if (!latestInvoice || JSON.stringify(latestInvoice) !== JSON.stringify(current) ||
          JSON.stringify(recalculateInvoice(latestInvoice, latest.usageEntries, latest.lateAdjustments, latest.items)) !== JSON.stringify(rebuilt)) {
        await showAlert('請求内容が更新されました。最新の内容を確認してもう一度操作してください。');
        return;
      }
      if (!await store.reissueInvoice(current, updated)) {
        store.refreshNow();
        await showAlert('再発行できませんでした。通信状態と最新の請求内容を確認してください。');
        return;
      }
      await showAlert('最新の金額で再発行しました。「印刷」から印刷できます。');
    } catch (error) {
      console.error('invoice reissue failed', error);
      await showAlert('最新の請求内容を取得できませんでした。通信状態を確認してください。');
    } finally {
      reissuingInvoiceIds.delete(invoiceId);
      if (button) button.disabled = false;
    }
  });
  root.querySelector('#btn-remove-ending')?.addEventListener('click', async () => {
    if (addingEndingMonth.has(invoiceId)) return;
    addingEndingMonth.add(invoiceId);
    try {
      const current = await store.fetchInvoiceById(invoiceId);
      const ending = current?.months.find((month) => month.endingCharge);
      if (!current || !ending) {
        store.refreshNow();
        return;
      }
      if (current.paidDate) {
        await showAlert('入金済みの請求書は金額を変更できません。');
        return;
      }
      if (!await showConfirm(`${formatYmJapanese(ending.yearMonth)}の終了月分（${formatYen(ending.subtotal)}）を取り消しますか？`)) return;
      const latest = await store.fetchInvoiceById(invoiceId);
      if (!latest || JSON.stringify(latest) !== JSON.stringify(current) ||
          !await store.updateInvoiceEndingMonth(current, {
            ...current,
            months: current.months.flatMap((month) => month !== ending ? [month] :
              month.yearMonth > current.cycleEndMonth ? [] : [{
                yearMonth: month.yearMonth, lines: [], note: '', endingRemoved: true,
                subtotal: 0, nonTaxableSubtotal: 0, taxableSubtotal: 0,
              }]),
            totalAmount: current.totalAmount - ending.subtotal,
            nonTaxableTotal: current.nonTaxableTotal - ending.nonTaxableSubtotal,
            taxableTotal: current.taxableTotal - ending.taxableSubtotal,
          })) {
        store.refreshNow();
        await showAlert('終了月分を取り消せませんでした。最新の請求書を確認してください。');
      }
    } catch (error) {
      console.error(error);
      await showAlert('請求書を確認できませんでした。通信状態を確認してください。');
    } finally {
      addingEndingMonth.delete(invoiceId);
    }
  });
  root.querySelector('#btn-append-ending')?.addEventListener('click', async () => {
    if (addingEndingMonth.has(invoiceId)) return;
    addingEndingMonth.add(invoiceId);
    try {
      const current = await store.fetchInvoiceById(invoiceId);
      if (!current || current.months.some((month) => month.endingCharge)) {
        await showAlert('請求書が更新されました。再読み込みして確認してください。');
        return;
      }
      if (current.paidDate) {
        await showAlert('入金済みの請求書は金額を変更できません。入金状況を確認し、必要に応じて「未入金に戻す」から変更してください。');
        return;
      }
      const month = current.months.find((row) => row.endingRemoved)?.yearMonth ?? addMonths(current.cycleEndMonth, 1);
      const preview = (ending?: EndingSelection) => {
        if (!ending) return current;
        const { usageEntries, items } = store.getState();
        const extra = buildInvoiceMonths({
          clientId: current.clientId, cycleStartMonth: month, cycleEndMonth: month, months: [month],
          isDue: true, insuranceInvoice: null, privateInvoice: null, combinedInvoice: null,
        }, usageEntries, [], items, current.billingCategory, {
          endingCharge: ending.charge, endingMonth: month,
        }).months[0];
        return {
          ...current, months: [...invoiceDisplayMonths(current).filter((row) => row.yearMonth !== month), extra],
          totalAmount: current.totalAmount + extra.subtotal,
          nonTaxableTotal: current.nonTaxableTotal + extra.nonTaxableSubtotal,
          taxableTotal: current.taxableTotal + extra.taxableSubtotal,
        };
      };
      const ending = await chooseEndingCharge('作成済みの請求書に終了月分を追加', [month], preview, true);
      if (!ending) return;
      const updated = preview(ending);
      const [existing, latest] = await Promise.all([
        store.fetchBillableInvoicesForMonth(current.clientId, month),
        store.fetchInvoiceById(invoiceId),
      ]);
      if (existing.some((entry) => entry.id !== current.id &&
          (current.billingCategory === 'combined' || entry.billingCategory === 'combined' ||
            entry.billingCategory === current.billingCategory))) {
        await showAlert('終了月を含む請求書が発行済みのため、追加できません。');
        return;
      }
      if (!latest || JSON.stringify(latest) !== JSON.stringify(current) ||
          JSON.stringify(preview(ending)) !== JSON.stringify(updated) ||
          !updated.months.find((entry) => entry.endingCharge)?.subtotal ||
          !await store.updateInvoiceEndingMonth(current, updated)) {
        store.refreshNow();
        await showAlert('終了月分を追加できませんでした。最新の請求内容を確認して、もう一度お試しください。');
      }
    } catch (error) {
      console.error(error);
      await showAlert('請求書を確認できませんでした。通信状態を確認してください。');
    } finally {
      addingEndingMonth.delete(invoiceId);
    }
  });
  root.querySelector('#btn-delete-invoice')?.addEventListener('click', async (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    const current = store.getState().invoices.find((entry) => entry.id === invoiceId);
    if (!current) return;
    button.disabled = true;
    try {
      const clientName = store.getState().clients.find((client) => client.id === current.clientId)?.name ?? '利用者不明';
      const start = formatYmJapanese(current.cycleStartMonth);
      const period = current.cycleStartMonth === current.cycleEndMonth ? start : `${start}〜${formatYmJapanese(current.cycleEndMonth)}`;
      const paidWarning = current.paidDate ? '\n入金済みのため、この請求書の入金記録も削除されます。' : '';
      if (!await showConfirm(`${clientName}さんの請求書を削除しますか？\n${current.invoiceNo || '番号未設定'} ／ ${period}分 ／ ${formatYen(current.totalAmount)}\n削除すると元に戻せません。月次利用入力の明細は残ります。${paidWarning}`, '請求書の削除')) return;
      if (store.getState().invoices.find((entry) => entry.id === invoiceId) !== current) {
        await showAlert('請求書が更新されました。最新の内容を確認してから削除してください。');
        return;
      }
      if (!await store.deleteInvoice(invoiceId)) {
        await showAlert('削除できませんでした。保存処理が終わったことと通信状態を確認し、もう一度お試しください。');
        return;
      }
      selectedInvoiceIds.delete(invoiceId);
      navigate('invoices');
    } finally {
      button.disabled = false;
    }
  });
  root.querySelector('#btn-print')?.addEventListener('click', async () => {
    if (invoice.totalAmount === 0) return;
    try {
      await waitForInvoiceImages(root);
      fitInvoiceForPrint();
      window.print();
    } catch { await showAlert('社印画像を読み込めませんでした。設定を確認してもう一度印刷してください。'); }
  });
  root.querySelector('#btn-paid')?.addEventListener('click', async () => {
    if (!(await showConfirm('この請求書を入金済みにします。よろしいですか?'))) return;
    store.saveInvoice({ ...invoice, paidDate: todayIso() });
  });
  root.querySelector('#btn-unpaid')?.addEventListener('click', async () => {
    if (!(await showConfirm('入金済みを取り消して未入金に戻します。よろしいですか?'))) return;
    store.saveInvoice({ ...invoice, paidDate: null });
  });

  root.querySelectorAll('.js-month-note').forEach((el) =>
    el.addEventListener('change', (e) => {
      const yearMonth = (e.target as HTMLInputElement).dataset.month!;
      const value = (e.target as HTMLInputElement).value;
      const current = store.getState().invoices.find((i) => i.id === invoiceId);
      if (!current) return;
      const months = invoiceDisplayMonths(current).map((month) => month.yearMonth === yearMonth ? { ...month, note: value } : month);
      store.saveInvoice({ ...current, months });
    })
  );
}

function monthRowHtml(month: Invoice['months'][number], idx: number, ratioLabel: string): string {
  const { month: monthNumber } = parseYearMonth(month.yearMonth);
  return `
    <tr>
      <td>${monthNumber}月分レンタル料</td>
      <td>${ratioLabel}</td>
      <td class="num">${formatYen(month.nonTaxableSubtotal)}</td>
      <td class="num">${formatYen(month.taxableSubtotal)}</td>
      <td class="num">${formatYen(month.subtotal)}</td>
      <td>
        <input type="text" class="js-month-note inv-note-input no-print" data-month="${month.yearMonth}" value="${escapeHtml(month.note)}" />
        <span class="inv-note-print">${escapeHtml(month.note)}</span>
      </td>
    </tr>
  `;
}

function adjustmentRowHtmlForTable(a: Invoice['adjustments'][number], categoryLabel: string): string {
  return `
    <tr>
      <td>${formatYmJapanese(a.originalYearMonth)}分(月遅れ)</td>
      <td>${categoryLabel}</td>
      <td class="num">${a.taxCategory === 'nontaxable' ? formatYen(a.amount) : formatYen(0)}</td>
      <td class="num">${a.taxCategory === 'taxable' ? formatYen(a.amount) : formatYen(0)}</td>
      <td class="num">${formatYen(a.amount)}</td>
      <td>${escapeHtml(a.reason || a.itemName)}</td>
    </tr>
  `;
}

function adjustmentsDetailBlockHtml(adjustments: Invoice['adjustments']): string {
  const total = adjustments.reduce((sum, a) => sum + a.amount, 0);
  return `
    <div class="invoice-month-block">
      <h4>月遅れ等の調整</h4>
      <table class="data-table">
        <thead>
          <tr>
            <th>本来の提供月</th>
            <th>理由</th>
            <th>品目</th>
            <th class="num">数量</th>
            <th class="num">単価</th>
            <th>税区分</th>
            <th class="num">金額</th>
          </tr>
        </thead>
        <tbody>
          ${adjustments
            .map(
              (a) => `
            <tr>
              <td>${formatYmJapanese(a.originalYearMonth)}</td>
              <td>${escapeHtml(a.reason)}</td>
              <td>${escapeHtml(a.itemName)}</td>
              <td class="num">${a.quantity}</td>
              <td class="num">${formatYen(a.unitPrice)}</td>
              <td>${TAX_CATEGORY_LABELS[a.taxCategory]}</td>
              <td class="num">${formatYen(a.amount)}</td>
            </tr>
          `
            )
            .join('')}
          <tr>
            <td colspan="6" style="text-align:right;font-weight:600">調整小計</td>
            <td class="num" style="font-weight:600">${formatYen(total)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  `;
}

function monthDetailBlockHtml(month: Invoice['months'][number]): string {
  return `
    <div class="invoice-month-block">
      <h4>${formatYmJapanese(month.yearMonth)}分</h4>
      <table class="data-table">
        <thead>
          <tr>
            <th>品目</th>
            <th class="num">数量</th>
            <th class="num">月額単価</th>
            <th>税区分</th>
            <th class="num">金額</th>
          </tr>
        </thead>
        <tbody>
          ${
            month.lines.length === 0
              ? `<tr class="empty-row"><td colspan="5">利用実績の入力がありません</td></tr>`
              : month.lines
                  .map(
                    (l) => `
              <tr>
                <td>${escapeHtml(l.itemName)}</td>
                <td class="num">${l.quantity}</td>
                <td class="num">${formatYen(l.unitPrice)}</td>
                <td>${TAX_CATEGORY_LABELS[l.taxCategory]}</td>
                <td class="num">${formatYen(l.amount)}</td>
              </tr>
            `
                  )
                  .join('')
          }
          <tr>
            <td colspan="4" style="text-align:right;color:var(--color-text-muted)">非課税小計 / 課税小計</td>
            <td class="num" style="color:var(--color-text-muted)">${formatYen(month.nonTaxableSubtotal)} / ${formatYen(month.taxableSubtotal)}</td>
          </tr>
          <tr>
            <td colspan="4" style="text-align:right;font-weight:600">小計</td>
            <td class="num" style="font-weight:600">${formatYen(month.subtotal)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  `;
}
