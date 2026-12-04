/**
 * Impressão sem janela pop-up: monta o documento num quadro (iframe) invisível e chama "imprimir" pelo próprio sistema.
 * (A política de segurança do site bloqueia scripts dentro do documento impresso — por isso a impressão não abria.)
 *
 * Bobina térmica (80 mm — Elgin i8 e similares): o Chrome não aceita "@page { size: 80mm auto }" (altura automática) e,
 * sem tamanho válido, imprime na folha padrão (A4/Carta) — sai uma folha grande quase em branco. Para os comprovantes de
 * 80 mm, o quadro é montado com 80 mm de largura, a altura real do conteúdo é medida e a página é definida com o tamanho
 * exato (80 mm × altura), sem margens: a impressora corta no fim do comprovante.
 */
const PX_TO_MM = 25.4 / 96;

export function printHtml(html: string) {
  const clean = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const receipt = /size:\s*80mm/i.test(clean);
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${receipt ? '80mm' : '210mm'};height:297mm;border:0;opacity:0;pointer-events:none`;
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open(); doc.write(clean); doc.close();
  const go = () => {
    if (receipt) fitReceipt(doc);
    const w = frame.contentWindow!;
    w.focus();
    w.print();
    setTimeout(() => frame.remove(), 60_000);
  };
  const pending = Array.from(doc.images).filter((i) => !i.complete);
  if (!pending.length) setTimeout(go, 150);
  else void Promise.all(pending.map((i) => new Promise((r) => { i.onload = r; i.onerror = r; }))).then(() => setTimeout(go, 50));
}

/** Página do tamanho exato do comprovante: 80 mm de largura × altura do conteúdo (+ folga para o corte). */
export function fitReceipt(doc: Document) {
  const body = doc.body;
  body.style.margin = '0';
  body.style.padding = '2mm 4mm 0 4mm';
  body.style.width = '72mm';
  body.style.boxSizing = 'content-box';
  // altura do conteúdo (não da janela): fim do último elemento do corpo
  const bottom = Math.max(0, ...Array.from(body.children).map((el) => el.getBoundingClientRect().bottom));
  const heightMm = Math.ceil((bottom || body.getBoundingClientRect().height) * PX_TO_MM) + 8;
  const style = doc.createElement('style');
  style.textContent = `@page { size: 80mm ${heightMm}mm; margin: 0; } html, body { margin: 0; }`;
  doc.head.appendChild(style);
}
