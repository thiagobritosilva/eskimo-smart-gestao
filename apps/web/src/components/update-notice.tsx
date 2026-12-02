import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

/**
 * Aviso de nova versão: telas que ficam abertas o dia todo (caixa) continuam com a versão carregada até recarregar.
 * A cada 2 minutos (e ao voltar para a aba) compara o script principal do index.html publicado com o desta página.
 */
const currentScript = () => Array.from(document.querySelectorAll<HTMLScriptElement>('script[src*="/assets/"]')).map((s) => new URL(s.src).pathname).sort().join('|');

export function UpdateNotice() {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const mine = currentScript();
    if (!mine) return; // ambiente de desenvolvimento
    let stop = false;
    const check = async () => {
      try {
        const html = await (await fetch('/', { cache: 'no-store', credentials: 'same-origin' })).text();
        const published = Array.from(html.matchAll(/<script[^>]+src="([^"]*\/assets\/[^"]+)"/g)).map((m) => new URL(m[1]!, location.origin).pathname).sort().join('|');
        if (!stop && published && published !== mine) setStale(true);
      } catch { /* sem rede: tenta de novo depois */ }
    };
    const id = setInterval(() => void check(), 120_000);
    const onVis = () => { if (document.visibilityState === 'visible') void check(); };
    document.addEventListener('visibilitychange', onVis);
    void check();
    return () => { stop = true; clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, []);
  if (!stale) return null;
  return (
    <div role="status" className="fixed inset-x-0 bottom-0 z-[100] flex flex-wrap items-center justify-center gap-3 bg-ink-900 px-4 py-2 text-sm text-white shadow-lg">
      <span><b>Nova versão do sistema disponível.</b> Termine a venda em andamento e atualize para usar as novidades.</span>
      <button className="flex items-center gap-1 rounded-md bg-white px-3 py-1 font-semibold text-ink-900" onClick={() => location.reload()}><RefreshCw className="h-4 w-4" /> Atualizar agora</button>
    </div>
  );
}
