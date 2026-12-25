import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound } from 'lucide-react';
import { api, errorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { Alert, Field, Modal, Spinner } from './ui';

interface Perm { code: string; label: string; sensitive?: boolean }
interface Token {
  id: string; name: string; scope: 'proprietario' | 'limitado'; permissions: string[]; prefix: string; created_at: string; expires_at: string | null;
  last_used_at: string | null; last_used_ip: string | null; use_count: number; revoked_at: string | null; revoke_reason: string | null;
  created_by_name: string; revoked_by_name: string | null; active: boolean;
}
interface ListResp { tokens: Token[]; readPermissions: Perm[]; limitedDefault: string[] }
interface Created { id: string; token: string; name: string; scope: string; expiresAt: string | null }

/** Tokens de API para leitura externa (somente GET). Somente o Proprietário. O valor aparece uma única vez. */
export function ApiTokens() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['api-tokens'], queryFn: () => api.get<ListResp>('/api-tokens') });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [revoking, setRevoking] = useState<Token | null>(null);
  const labels = new Map((q.data?.readPermissions ?? []).map((p) => [p.code, p.label]));
  return (
    <div className="card space-y-4 p-5 lg:col-span-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 font-semibold text-ink-900"><KeyRound className="h-4 w-4" /> Tokens de API (leitura externa)</h2>
          <p className="text-sm text-slate-500">Para planilhas, painéis ou sistemas externos <b>lerem</b> dados do sistema. Todo token é <b>somente leitura</b> (não lança, altera nem apaga nada) e não acessa login, usuários, auditoria, configurações nem a IA.</p>
        </div>
        <button className="btn-primary" onClick={() => setCreating(true)}><KeyRound className="h-4 w-4" /> Criar token</button>
      </div>
      {q.isLoading ? <Spinner /> : q.error ? <Alert>{errorMessage(q.error)}</Alert> : !q.data!.tokens.length ? (
        <div className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-sm text-slate-500">Nenhum token criado.</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50"><tr><th className="th">Nome</th><th className="th">Acesso</th><th className="th">Validade</th><th className="th">Último uso</th><th className="th">Situação</th><th className="th" /></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {q.data!.tokens.map((t) => (
                <tr key={t.id} className={t.active ? '' : 'text-slate-400'}>
                  <td className="td"><div className="font-medium">{t.name}</div><div className="font-mono text-xs text-slate-500">{t.prefix}…</div><div className="text-xs text-slate-500">criado por {t.created_by_name} em {formatDateTime(t.created_at)}</div></td>
                  <td className="td text-xs">{t.scope === 'proprietario' ? <b>Proprietário (lê tudo)</b> : <>Limitado: {t.permissions.map((p) => labels.get(p)?.split(' (')[0] ?? p).join(', ')}</>}</td>
                  <td className="td text-xs">{t.expires_at ? formatDateTime(t.expires_at) : 'sem validade'}</td>
                  <td className="td text-xs">{t.last_used_at ? <>{formatDateTime(t.last_used_at)}<div className="text-slate-500">{t.use_count} uso(s){t.last_used_ip ? ` · IP ${t.last_used_ip}` : ''}</div></> : 'nunca usado'}</td>
                  <td className="td text-xs">{t.revoked_at ? <>Revogado por {t.revoked_by_name} em {formatDateTime(t.revoked_at)}<div className="text-slate-500">{t.revoke_reason}</div></> : t.active ? <span className="font-semibold text-emerald-700">Ativo</span> : 'Expirado'}</td>
                  <td className="td text-right">{!t.revoked_at && <button className="btn-ghost px-2 py-1 text-xs text-red-700" onClick={() => setRevoking(t)}>Revogar</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
        <summary className="cursor-pointer font-medium text-slate-700">Como usar o token</summary>
        <p className="mt-2">Envie o token no cabeçalho de cada requisição GET: <code className="rounded bg-white px-1">Authorization: Bearer esk_…</code>. Exemplos de leitura: <code>/api/token-info</code> (confere o acesso), <code>/api/products</code>, <code>/api/stock/reorder</code>, <code>/api/dashboard</code>, <code>/api/products/inventory-sheet.xlsx</code>.</p>
        <pre className="mt-2 overflow-x-auto rounded bg-white p-2">curl -H "Authorization: Bearer esk_…" {window.location.origin}/api/products</pre>
        <p className="mt-2">Guarde o token como uma senha (gerenciador de senhas ou cofre do sistema que vai usá-lo). Nunca cole em conversa, e-mail ou planilha compartilhada. Se vazar, revogue aqui e crie outro.</p>
      </details>
      {creating && q.data && <CreateToken perms={q.data.readPermissions} defaults={q.data.limitedDefault} onClose={() => setCreating(false)} onCreated={(c) => { setCreating(false); setCreated(c); void qc.invalidateQueries({ queryKey: ['api-tokens'] }); }} />}
      {created && <ShowToken c={created} onClose={() => setCreated(null)} />}
      {revoking && <Revoke t={revoking} onClose={() => setRevoking(null)} onDone={() => { setRevoking(null); void qc.invalidateQueries({ queryKey: ['api-tokens'] }); }} />}
    </div>
  );
}

function CreateToken({ perms, defaults, onClose, onCreated }: { perms: Perm[]; defaults: string[]; onClose: () => void; onCreated: (c: Created) => void }) {
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'limitado' | 'proprietario'>('limitado');
  const [sel, setSel] = useState<string[]>(defaults);
  const [days, setDays] = useState('90');
  const m = useMutation({
    mutationFn: () => api.post<Created>('/api-tokens', { name, scope, permissions: scope === 'limitado' ? sel : undefined, expiresInDays: days ? Number(days) : null }),
    onSuccess: onCreated,
  });
  const toggle = (code: string) => setSel((s) => (s.includes(code) ? s.filter((x) => x !== code) : [...s, code]));
  return (
    <Modal open title="Criar token de API" onClose={onClose} dismissible={false}>
      <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
        <Field label="Nome (para que serve)"><input className="input" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Planilha do contador, Painel da loja" /></Field>
        <div className="space-y-2">
          <div className="text-sm font-medium text-slate-700">Acesso</div>
          <label className="flex gap-2 rounded-lg border border-slate-200 p-3 text-sm">
            <input type="radio" checked={scope === 'limitado'} onChange={() => setScope('limitado')} />
            <span><b>Leitura limitada</b> — só as áreas marcadas abaixo.</span>
          </label>
          {scope === 'limitado' && (
            <div className="grid gap-1 pl-6 sm:grid-cols-2">
              {perms.map((p) => (
                <label key={p.code} className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-1" checked={sel.includes(p.code)} onChange={() => toggle(p.code)} />
                  <span>{p.label}{p.sensitive && <span className="ml-1 rounded bg-amber-100 px-1 text-xs text-amber-800">sensível</span>}</span>
                </label>
              ))}
            </div>
          )}
          <label className="flex gap-2 rounded-lg border border-slate-200 p-3 text-sm">
            <input type="radio" checked={scope === 'proprietario'} onChange={() => setScope('proprietario')} />
            <span><b>Leitura como proprietário</b> — lê tudo o que você lê: financeiro, custos, clientes (dados pessoais), notas fiscais. Use só em sistema de sua confiança.</span>
          </label>
        </div>
        <Field label="Validade">
          <select className="input" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="30">30 dias</option><option value="90">90 dias</option><option value="365">1 ano</option><option value="">Sem validade (até revogar)</option>
          </select>
        </Field>
        {scope === 'proprietario' && <Alert kind="warning">Este token dá acesso de leitura a dados pessoais de clientes e funcionários. Pela LGPD, quem recebe o token passa a tratar esses dados: compartilhe só com sistema ou pessoa de confiança e revogue quando não for mais necessário.</Alert>}
        {m.error && <Alert>{errorMessage(m.error)}</Alert>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button>
          <button className="btn-primary" disabled={m.isPending || name.trim().length < 2 || (scope === 'limitado' && !sel.length)}>Criar token</button>
        </div>
      </form>
    </Modal>
  );
}

function ShowToken({ c, onClose }: { c: Created; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal open title={`Token criado: ${c.name}`} onClose={onClose} dismissible={false}>
      <div className="space-y-3">
        <Alert kind="warning"><b>Copie agora.</b> Por segurança, o token aparece <b>só esta vez</b>: o sistema guarda apenas uma impressão digital dele e não consegue mostrá-lo de novo. Se perder, revogue e crie outro.</Alert>
        <div className="flex gap-2">
          <input className="input flex-1 font-mono text-xs" readOnly value={c.token} aria-label="Token de API" onFocus={(e) => e.target.select()} />
          <button type="button" className="btn-secondary" onClick={() => void navigator.clipboard?.writeText(c.token).then(() => setCopied(true))}><Copy className="h-4 w-4" /> {copied ? 'Copiado' : 'Copiar'}</button>
        </div>
        <p className="text-xs text-slate-500">{c.expiresAt ? `Válido até ${formatDateTime(c.expiresAt)}.` : 'Sem validade: vale até ser revogado.'} Somente leitura.</p>
        <div className="flex justify-end"><button className="btn-primary" onClick={onClose}>Já copiei, fechar</button></div>
      </div>
    </Modal>
  );
}

function Revoke({ t, onClose, onDone }: { t: Token; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => api.post(`/api-tokens/${t.id}/revoke`, { reason }), onSuccess: onDone });
  return (
    <Modal open title={`Revogar token "${t.name}"`} onClose={onClose}>
      <form className="space-y-3" onSubmit={(e: FormEvent) => { e.preventDefault(); m.mutate(); }}>
        <p className="text-sm text-slate-600">O token para de funcionar na hora. A revogação fica registrada na auditoria e não pode ser desfeita (crie outro se precisar).</p>
        <Field label="Motivo"><input className="input" autoFocus maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: não uso mais a planilha; token exposto" /></Field>
        {m.error && <Alert>{errorMessage(m.error)}</Alert>}
        <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose}>Cancelar</button><button className="btn-primary bg-red-600" disabled={reason.trim().length < 3 || m.isPending}>Revogar</button></div>
      </form>
    </Modal>
  );
}
