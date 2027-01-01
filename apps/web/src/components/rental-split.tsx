import clsx from 'clsx';

/** Parcela da conta a receber do aluguel (data, valor e forma prevista). */
export interface SplitRow { dueDate: string; amount: string; methodCode: string }

export const SPLIT_METHODS: { code: string; label: string }[] = [
  { code: 'pix', label: 'Pix' }, { code: 'dinheiro', label: 'Dinheiro' }, { code: 'boleto', label: 'Boleto' },
  { code: 'debito', label: 'Débito' }, { code: 'credito', label: 'Crédito' }, { code: 'transferencia', label: 'Transferência' },
];
const toC = (v: string) => { const n = Number(v.replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const br = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dec = (c: number) => (c / 100).toFixed(2).replace('.', ',');
const addMonth = (d: string, n: number) => { const x = new Date(`${d}T12:00:00`); x.setMonth(x.getMonth() + n); return x.toISOString().slice(0, 10); };

/** Parcelas prontas para a API (valor com ponto), ou o erro a mostrar. */
export function splitPayload(rows: SplitRow[], totalCents: number): { installments: { dueDate: string; amount: string }[]; methodCode: string } | string {
  if (!rows.length) return 'Informe as parcelas do pagamento.';
  const cs = rows.map((r) => toC(r.amount));
  if (cs.some((c) => !(c > 0))) return 'Cada parcela precisa de um valor maior que zero.';
  if (rows.some((r) => !r.dueDate)) return 'Informe a data de cada parcela.';
  const sum = cs.reduce((t, c) => t + c, 0);
  if (sum !== totalCents) return `A soma das parcelas (${br(sum)}) precisa ser igual ao aluguel + frete (${br(totalCents)}).`;
  return { installments: rows.map((r, i) => ({ dueDate: r.dueDate, amount: (cs[i]! / 100).toFixed(2) })), methodCode: rows[0]!.methodCode };
}

/**
 * Pagamento do aluguel em partes: à vista (uma data) ou dividido — 50% agora e 50% na retirada, 2x no boleto, várias datas.
 * Cada parte vira uma parcela da mesma conta a receber (baixada no Financeiro quando o cliente pagar).
 */
export function RentalSplit({ totalCents, today, pickup, split, onSplit, rows, onRows }: {
  totalCents: number; today: string; pickup: string; split: boolean; onSplit: (v: boolean) => void; rows: SplitRow[]; onRows: (r: SplitRow[]) => void;
}) {
  const sum = rows.reduce((t, r) => t + (toC(r.amount) || 0), 0);
  const half = Math.floor(totalCents / 2);
  const fifty = () => onRows([{ dueDate: today, amount: dec(totalCents - half), methodCode: rows[0]?.methodCode ?? 'pix' }, { dueDate: pickup, amount: dec(half), methodCode: rows[1]?.methodCode ?? 'pix' }]);
  const twoBoleto = () => onRows([{ dueDate: pickup, amount: dec(totalCents - half), methodCode: 'boleto' }, { dueDate: addMonth(pickup, 1), amount: dec(half), methodCode: 'boleto' }]);
  const set = (i: number, k: keyof SplitRow, v: string) => onRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <div className="space-y-2 rounded-lg border border-slate-200 p-3" data-split-box>
      <div className="text-sm font-medium text-slate-700">Pagamento do aluguel ({br(totalCents)})</div>
      <div className="flex gap-2" role="group" aria-label="Pagamento do aluguel">
        <button type="button" data-split="nao" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', !split ? 'border-sky-500 bg-sky-50 font-semibold text-sky-800' : 'border-slate-200')} onClick={() => onSplit(false)}>Uma parcela</button>
        <button type="button" data-split="sim" className={clsx('flex-1 rounded-lg border px-3 py-2 text-sm', split ? 'border-sky-500 bg-sky-50 font-semibold text-sky-800' : 'border-slate-200')} onClick={() => { onSplit(true); if (!rows.length) fifty(); }}>Em partes</button>
      </div>
      {split && (
        <>
          <div className="flex flex-wrap gap-2 text-xs">
            <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" onClick={fifty}>50% agora / 50% na retirada</button>
            <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" onClick={twoBoleto}>2x no boleto</button>
            <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" disabled={rows.length >= 12} onClick={() => onRows([...rows, { dueDate: pickup, amount: dec(Math.max(0, totalCents - sum)), methodCode: 'pix' }])}>+ parcela</button>
          </div>
          {rows.map((r, i) => (
            <div key={i} className="grid grid-cols-[1fr_1fr_1fr_auto] items-center gap-2">
              <input type="date" className="input" aria-label={`Data da parcela ${i + 1}`} value={r.dueDate} onChange={(e) => set(i, 'dueDate', e.target.value)} />
              <input className="input" aria-label={`Valor da parcela ${i + 1}`} inputMode="decimal" value={r.amount} onChange={(e) => set(i, 'amount', e.target.value)} />
              <select className="input" aria-label={`Forma da parcela ${i + 1}`} value={r.methodCode} onChange={(e) => set(i, 'methodCode', e.target.value)}>
                {SPLIT_METHODS.map((m) => <option key={m.code} value={m.code}>{m.label}</option>)}
              </select>
              <button type="button" className="text-xs text-red-700" onClick={() => onRows(rows.filter((_, j) => j !== i))}>remover</button>
            </div>
          ))}
          <div className={clsx('text-xs', sum === totalCents ? 'text-slate-600' : 'text-red-700')}>
            Soma das parcelas: <b>{br(sum)}</b> de {br(totalCents)}. Cada parcela fica em Contas a receber na data e é baixada quando o cliente pagar
            (a parte já recebida hoje: dê baixa no Financeiro informando a forma).
          </div>
        </>
      )}
    </div>
  );
}
