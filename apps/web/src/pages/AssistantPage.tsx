import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Plus, Send, Settings2, ShieldCheck } from 'lucide-react';
import clsx from 'clsx';
import { api, errorMessage } from '../lib/api';
import { useIsOwner } from '../lib/auth';
import { Alert, Field, Modal, PageHeader, Spinner } from '../components/ui';

interface Status {
  enabled: boolean; model: string; daily_limit: number; models: string[]; used_today: number;
  key: { configured: boolean; last4?: string; updated_at?: string };
}
interface ConvSummary { id: string; title: string; started_at: string; messages: number }
interface Msg { id?: string; role: 'user' | 'assistant'; content: string; created_at?: string }
interface ToolCall { tool_name: string; status: 'ok' | 'sem_dados' | 'erro'; result_summary: string; occurred_at: string }
interface Conversation { id: string; title: string; messages: Msg[]; tools: ToolCall[] }

const MODEL_LABEL: Record<string, string> = {
  'claude-opus-5-6': 'Claude Opus 5.6 (mais preciso)',
  'claude-sonnet-5-6': 'Claude Sonnet 5.6 (equilíbrio)',
  'claude-haiku-5-5': 'Claude Haiku 5.5 (mais barato)',
};
const TOOL_LABEL: Record<string, string> = {
  vendas_resumo: 'Análise de vendas', produtos_ranking_mensal: 'Ranking mensal', dre: 'DRE', financeiro_resumo: 'Financeiro',
  rentabilidade: 'Rentabilidade', estoque_reposicao: 'Reposição de estoque',
};
const EXAMPLES = [
  'Quanto vendi ontem e como foi em relação ao mesmo dia da semana passada?',
  'Quais os 5 produtos que mais venderam neste mês?',
  'Como está a DRE do mês passado?',
  'O que está em falta ou abaixo do mínimo no estoque?',
];

/** Negrito (**x**) e quebras de linha; o resto fica como texto puro (nada de HTML vindo do provedor). */
function Rich({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  text.split(/(\*\*[^*]+\*\*)/g).forEach((p, i) => parts.push(p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : p));
  return <div className="whitespace-pre-wrap break-words">{parts}</div>;
}

export function AssistantPage() {
  const isOwner = useIsOwner();
  const qc = useQueryClient();
  const [convId, setConvId] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [config, setConfig] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  const status = useQuery({ queryKey: ['ai-status'], queryFn: () => api.get<Status>('/ai/status'), enabled: isOwner });
  const list = useQuery({ queryKey: ['ai-convs'], queryFn: () => api.get<ConvSummary[]>('/ai/conversations'), enabled: isOwner });
  const conv = useQuery({ queryKey: ['ai-conv', convId], queryFn: () => api.get<Conversation>(`/ai/conversations/${convId}`), enabled: isOwner && !!convId });

  const ask = useMutation({
    mutationFn: (message: string) => api.post<{ conversationId: string; answer: string }>('/ai/chat', { conversationId: convId, message }),
    onMutate: (m) => { setPending(m); setText(''); },
    onSuccess: (r) => {
      setConvId(r.conversationId);
      qc.invalidateQueries({ queryKey: ['ai-conv', r.conversationId] });
      qc.invalidateQueries({ queryKey: ['ai-convs'] });
      qc.invalidateQueries({ queryKey: ['ai-status'] });
    },
    onSettled: () => setPending(null),
  });

  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [conv.data, pending]);

  if (!isOwner) return <div className="card p-8 text-center text-sm text-slate-500">O Assistente IA é exclusivo dos Proprietários.</div>;

  const st = status.data;
  const ready = !!st?.enabled && !!st?.key.configured;
  const messages: Msg[] = convId ? conv.data?.messages ?? [] : [];
  const send = (m: string) => { const q = m.trim(); if (q && !ask.isPending) ask.mutate(q); };

  return (
    <>
      <PageHeader
        title="Assistente IA"
        subtitle="Perguntas em linguagem natural sobre vendas, estoque e financeiro — somente leitura, com os dados reais do sistema."
        actions={<>
          <button className="btn-secondary" onClick={() => { setConvId(null); ask.reset(); }}><Plus className="h-4 w-4" /> Nova conversa</button>
          <button className="btn-secondary" onClick={() => setConfig(true)}><Settings2 className="h-4 w-4" /> Configurar</button>
        </>}
      />

      {status.isLoading ? <Spinner /> : !ready && (
        <div className="mb-4"><Alert kind="warning">
          {!st?.key.configured ? 'Cadastre a chave da API da Anthropic em "Configurar" para usar o assistente.' : 'O assistente está desligado. Ligue-o em "Configurar".'}
        </Alert></div>
      )}

      <div className="grid gap-4 lg:grid-cols-[240px_1fr]">
        <aside className="card hidden max-h-[70vh] overflow-y-auto p-2 lg:block">
          <p className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Conversas</p>
          {(list.data ?? []).length === 0 && <p className="px-2 py-2 text-xs text-slate-400">Nenhuma conversa ainda.</p>}
          {(list.data ?? []).map((c) => (
            <button key={c.id} onClick={() => setConvId(c.id)}
              className={clsx('block w-full truncate rounded-lg px-2 py-1.5 text-left text-sm', c.id === convId ? 'bg-brand-50 text-brand-700' : 'text-slate-700 hover:bg-slate-50')}
              title={c.title}>
              {c.title}
            </button>
          ))}
        </aside>

        <section className="card flex min-h-[60vh] flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto p-4" data-chat>
            {messages.length === 0 && !pending && (
              <div className="flex flex-col items-center py-10 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-50 text-brand-600"><Bot className="h-6 w-6" /></div>
                <p className="mt-3 text-sm text-slate-500">Experimente perguntar:</p>
                <div className="mt-3 flex max-w-xl flex-wrap justify-center gap-2">
                  {EXAMPLES.map((e) => (
                    <button key={e} className="rounded-full border border-slate-200 px-3 py-1 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50" disabled={!ready || ask.isPending} onClick={() => send(e)}>{e}</button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={m.id ?? i} className={clsx('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
                <div data-role={m.role} className={clsx('max-w-[85%] rounded-2xl px-4 py-2 text-sm', m.role === 'user' ? 'bg-brand-600 text-white' : 'bg-slate-100 text-ink-900')}>
                  <Rich text={m.content} />
                </div>
              </div>
            ))}
            {pending && (
              <>
                <div className="flex justify-end"><div className="max-w-[85%] rounded-2xl bg-brand-600 px-4 py-2 text-sm text-white"><Rich text={pending} /></div></div>
                <div className="flex items-center gap-2 text-sm text-slate-500"><Spinner className="h-4 w-4" /> Consultando os dados…</div>
              </>
            )}
            {ask.isError && <Alert>{errorMessage(ask.error)}</Alert>}
            {convId && (conv.data?.tools.length ?? 0) > 0 && (
              <details className="text-xs text-slate-500">
                <summary className="cursor-pointer">Consultas feitas nesta conversa ({conv.data!.tools.length})</summary>
                <ul className="mt-1 space-y-0.5">
                  {conv.data!.tools.map((t, i) => (
                    <li key={i}>
                      {new Date(t.occurred_at).toLocaleString('pt-BR')} — {TOOL_LABEL[t.tool_name] ?? t.tool_name}:{' '}
                      <span className={t.status === 'erro' ? 'text-red-600' : t.status === 'sem_dados' ? 'text-amber-700' : ''}>{t.result_summary}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div ref={end} />
          </div>
          <form className="flex gap-2 border-t border-slate-200 p-3" onSubmit={(e) => { e.preventDefault(); send(text); }}>
            <input className="input" aria-label="Pergunta ao assistente" placeholder={ready ? 'Pergunte sobre vendas, estoque ou financeiro…' : 'Configure o assistente para começar'}
              value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} disabled={!ready || ask.isPending} />
            <button className="btn-primary" type="submit" disabled={!ready || ask.isPending || !text.trim()} aria-label="Enviar"><Send className="h-4 w-4" /></button>
          </form>
          <p className="flex items-center gap-1 px-3 pb-3 text-[11px] text-slate-400">
            <ShieldCheck className="h-3.5 w-3.5" />
            Somente leitura. Nomes, CPF/CNPJ, telefones e endereços não são enviados ao provedor (CPF, telefone e e-mail digitados são mascarados).
            {st && ` Hoje: ${st.used_today}/${st.daily_limit} perguntas.`}
          </p>
        </section>
      </div>

      {config && st && <ConfigModal status={st} onClose={() => setConfig(false)} />}
    </>
  );
}

function ConfigModal({ status, onClose }: { status: Status; onClose: () => void }) {
  const qc = useQueryClient();
  const [key, setKey] = useState('');
  const [enabled, setEnabled] = useState(status.enabled);
  const [model, setModel] = useState(status.model);
  const [limit, setLimit] = useState(String(status.daily_limit));
  const [msg, setMsg] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['ai-status'] });
  const saveKey = useMutation({
    mutationFn: () => api.put<{ last4: string }>('/ai/key', { key }),
    onSuccess: (r) => { setKey(''); setMsg(`Chave gravada (final ${r.last4}).`); refresh(); },
  });
  const removeKey = useMutation({ mutationFn: () => api.delete('/ai/key'), onSuccess: () => { setMsg('Chave removida.'); refresh(); } });
  const save = useMutation({
    mutationFn: () => api.put('/ai/config', { enabled, model, daily_limit: Number(limit) }),
    onSuccess: () => { refresh(); onClose(); },
  });
  const err = saveKey.error ?? removeKey.error ?? save.error;
  return (
    <Modal open title="Configurar Assistente IA" onClose={onClose} dismissible={false}
      footer={<>
        <button className="btn-secondary" onClick={onClose}>Fechar</button>
        <button className="btn-primary" onClick={() => save.mutate()} disabled={save.isPending}>Salvar</button>
      </>}>
      <div className="space-y-4">
        {err && <Alert>{errorMessage(err)}</Alert>}
        {msg && <Alert kind="success">{msg}</Alert>}
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-sm font-medium text-ink-900">Chave da API da Anthropic</p>
          <p className="mt-1 text-xs text-slate-500">
            {status.key.configured ? `Cadastrada (final ${status.key.last4}). Para trocar, cole a nova abaixo.` : 'Nenhuma chave cadastrada.'}{' '}
            Gere a chave no Console da Anthropic (platform.claude.com › API keys). Ela fica cifrada no servidor e nunca é exibida de novo.
            Não envie a chave por chat ou e-mail.
          </p>
          <div className="mt-2 flex gap-2">
            <input className="input" type="password" autoComplete="off" aria-label="Chave da API" placeholder="sk-ant-…" value={key} onChange={(e) => setKey(e.target.value)} />
            <button className="btn-secondary" disabled={!key.trim() || saveKey.isPending} onClick={() => saveKey.mutate()}>Gravar</button>
          </div>
          {status.key.configured && (
            <button className="mt-2 text-xs text-red-600 hover:underline" onClick={() => { if (confirm('Remover a chave? O assistente para de funcionar até cadastrar outra.')) removeKey.mutate(); }}>Remover chave</button>
          )}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} aria-label="Assistente ligado" />
          Assistente ligado
        </label>
        <Field label="Modelo" hint="O Opus responde melhor; o Haiku custa bem menos. O custo é cobrado pela Anthropic na conta da chave.">
          <select className="input" value={model} onChange={(e) => setModel(e.target.value)}>
            {status.models.map((m) => <option key={m} value={m}>{MODEL_LABEL[m] ?? m}</option>)}
          </select>
        </Field>
        <Field label="Limite de perguntas por dia (por Proprietário)">
          <input className="input" type="number" min={1} max={500} value={limit} onChange={(e) => setLimit(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
