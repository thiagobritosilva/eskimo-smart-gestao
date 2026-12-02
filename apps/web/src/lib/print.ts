/**
 * Impressão sem janela pop-up: monta o documento num quadro (iframe) invisível e chama "imprimir" pelo próprio sistema.
 * (A política de segurança do site bloqueia scripts dentro do documento impresso — por isso a impressão não abria.)
 */
export function printHtml(html: string) {
  const clean = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0;opacity:0;pointer-events:none';
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open(); doc.write(clean); doc.close();
  const go = () => {
    const w = frame.contentWindow!;
    w.focus();
    w.print();
    setTimeout(() => frame.remove(), 60_000);
  };
  const pending = Array.from(doc.images).filter((i) => !i.complete);
  if (!pending.length) setTimeout(go, 150);
  else void Promise.all(pending.map((i) => new Promise((r) => { i.onload = r; i.onerror = r; }))).then(() => setTimeout(go, 50));
}
