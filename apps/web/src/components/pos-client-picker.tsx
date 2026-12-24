import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search, UserRound } from 'lucide-react';
import { api } from '../lib/api';

/** Cliente já cadastrado em Clientes (pessoa física ou jurídica), escolhido no caixa. */
export interface PosClient {
  id: string; name: string; legal_name: string | null; person_type: string | null; document: string | null; rg?: string | null; phone: string | null; address: string | null;
  email?: string | null; street?: string | null; street_number?: string | null; complement?: string | null; district?: string | null; city?: string | null; uf?: string | null; cep?: string | null; ie?: string | null; ie_indicator?: string | null;
}

/** Nome que vai na nota/termo: razão social da empresa (PJ) ou o nome da pessoa. */
export const clientNoteName = (c: PosClient) => (c.person_type === 'PJ' && c.legal_name ? c.legal_name : c.name);

export function formatDoc(d: string | null | undefined) {
  const v = (d ?? '').replace(/\D/g, '');
  if (v.length === 11) return v.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  if (v.length === 14) return v.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  return v;
}

/**
 * Busca de cliente cadastrado pelo nome, razão social ou CPF/CNPJ. Ao escolher, preenche os dados do formulário
 * (quem chama decide quais). Cliente novo: basta preencher os campos — ele é cadastrado sozinho ao finalizar.
 */
export function ClientPicker({ onPick, autoFocus, endpoint = '/pos/clients' }: { onPick: (c: PosClient) => void; autoFocus?: boolean; endpoint?: string }) {
  const [q, setQ] = useState('');
  const [dq, setDq] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => { const t = setTimeout(() => setDq(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const r = useQuery({ queryKey: ['pos', 'clients', endpoint, dq], enabled: dq.length >= 2, queryFn: () => api.get<PosClient[]>(`${endpoint}?q=${encodeURIComponent(dq)}`) });
  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50/50 p-2">
      <label className="flex items-center gap-2 text-sm font-medium text-slate-700"><Search className="h-4 w-4" /> Cliente já cadastrado? Busque pelo nome ou CPF/CNPJ</label>
      <input className="input mt-1" aria-label="Buscar cliente cadastrado" autoFocus={autoFocus} value={q} onChange={(e) => { setQ(e.target.value); setPicked(null); }} placeholder="Ex.: Maria, Sorveteria, 123.456…" />
      {picked && <div className="mt-1 text-xs text-emerald-700">✔ {picked} — dados preenchidos abaixo. Confira.</div>}
      {!picked && dq.length >= 2 && r.data && (
        r.data.length === 0
          ? <div className="mt-1 text-xs text-slate-500">Nenhum cliente encontrado. Preencha os dados abaixo: o cliente é cadastrado automaticamente ao finalizar.</div>
          : (
            <ul className="mt-1 max-h-48 divide-y divide-slate-100 overflow-auto rounded-md border border-slate-200 bg-white">
              {r.data.map((c) => (
                <li key={c.id}>
                  <button type="button" data-client={c.document ?? c.id} className="flex w-full items-start gap-2 px-2 py-1.5 text-left text-sm hover:bg-sky-50"
                    onClick={() => { onPick(c); setPicked(clientNoteName(c)); setQ(''); }}>
                    <UserRound className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                    <span className="min-w-0">
                      <span className="font-medium text-ink-900">{c.name}</span>
                      {c.person_type === 'PJ' && c.legal_name && c.legal_name !== c.name && <span className="text-slate-500"> — {c.legal_name}</span>}
                      <span className="block text-xs text-slate-500">{[c.document ? `${c.person_type === 'PJ' ? 'CNPJ' : 'CPF'} ${formatDoc(c.document)}` : 'sem CPF/CNPJ', c.phone, c.address].filter(Boolean).join(' · ')}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )
      )}
    </div>
  );
}
