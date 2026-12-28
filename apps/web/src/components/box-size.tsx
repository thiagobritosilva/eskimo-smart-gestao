import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
import { formatQty, toDecimal } from '../lib/format';
import { useActiveProducts } from './stock';
import { Alert, Spinner } from './ui';

/** Unidades por caixa (média) de vários produtos de uma vez: busque, marque e aplique. */
export function BoxSizeEditor({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const products = useActiveProducts();
  const [search, setSearch] = useState('');
  const [onlyEmpty, setOnlyEmpty] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [value, setValue] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const norm = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const list = useMemo(() => (products.data ?? []).filter((p) => (!search || norm(`${p.name} ${p.internal_code}`).includes(norm(search))) && (!onlyEmpty || !p.qty_per_box)), [products.data, search, onlyEmpty]);
  const m = useMutation({
    mutationFn: (qty: string | null) => api.post<{ changed: number; total: number }>('/products/box-size', { productIds: [...sel], qtyPerBox: qty }),
    onSuccess: (r, qty) => { setDone(`${r.changed} produto(s) atualizado(s)${qty ? ` para ${qty.replace('.', ',')} un/cx` : ' (média removida)'}.`); setSel(new Set()); void qc.invalidateQueries({ queryKey: ['products'] }); },
  });
  const allShown = list.length > 0 && list.every((p) => sel.has(p.id));
  const toggleAll = () => setSel((s) => { const n = new Set(s); list.forEach((p) => (allShown ? n.delete(p.id) : n.add(p.id))); return n; });
  if (products.isLoading) return <Spinner />;
  const qty = toDecimal(value);
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600">Busque (ex.: <i>picolé</i>, <i>sorvete</i>, <i>seleto</i>), marque os produtos e aplique a média de unidades por caixa. Ela vira o padrão nos pedidos em CX e na entrada da nota; no pedido ainda dá para ajustar.</p>
      <div className="flex flex-wrap gap-2">
        <input className="input flex-1" autoFocus placeholder="Buscar produto ou código" value={search} onChange={(e) => setSearch(e.target.value)} />
        <label className="flex items-center gap-1 text-sm text-slate-600"><input type="checkbox" checked={onlyEmpty} onChange={(e) => setOnlyEmpty(e.target.checked)} /> só sem média</label>
      </div>
      <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-slate-200">
        <table className="min-w-full divide-y divide-slate-100 text-sm">
          <thead className="sticky top-0 bg-slate-50"><tr><th className="th w-8"><input type="checkbox" aria-label="Marcar todos" checked={allShown} onChange={toggleAll} /></th><th className="th">Produto</th><th className="th text-right">Un/cx hoje</th></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {list.map((p) => (
              <tr key={p.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setSel((s) => { const n = new Set(s); if (n.has(p.id)) n.delete(p.id); else n.add(p.id); return n; })}>
                <td className="td"><input type="checkbox" readOnly checked={sel.has(p.id)} aria-label={p.name} /></td>
                <td className="td">{p.name}<div className="font-mono text-xs text-slate-400">{p.internal_code}</div></td>
                <td className="td text-right tabular-nums">{p.qty_per_box ? formatQty(p.qty_per_box) : <span className="text-slate-400">—</span>}</td>
              </tr>
            ))}
            {!list.length && <tr><td colSpan={3} className="td py-6 text-center text-slate-500">Nenhum produto.</td></tr>}
          </tbody>
        </table>
      </div>
      {m.error && <Alert>{errorMessage(m.error)}</Alert>}
      {done && <Alert kind="success">{done}</Alert>}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 pt-3">
        <span className="mr-auto text-sm text-slate-500">{sel.size} selecionado(s)</span>
        <input className="input w-32" inputMode="decimal" placeholder="Un por caixa" aria-label="Unidades por caixa" value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn-primary" disabled={!sel.size || !(Number(qty) > 0) || m.isPending} onClick={() => { setDone(null); m.mutate(qty); }}>Aplicar aos selecionados</button>
        <button className="btn-ghost text-red-700" disabled={!sel.size || m.isPending} onClick={() => { setDone(null); m.mutate(null); }}>Remover média</button>
        <button className="btn-secondary" onClick={onClose}>Fechar</button>
      </div>
    </div>
  );
}
