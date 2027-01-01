import { printHtml } from '../lib/print';
import type { MirrorSale } from './sale-mirror';
import { cep, digits, doc, esc, money, qty, row, ymdBR } from './sale-order';

/**
 * Termo de entrega e locação de carrinho (A4, retrato), gerado a partir da venda a cliente que alugou o carrinho.
 * Sai todo preenchido (locadora, locatário, carrinho, período, valor, pedido vinculado e estado do carrinho na entrega):
 * só imprimir e colher as assinaturas. Base: locação de coisas (Código Civil, arts. 565 a 578). Com a assinatura de
 * duas testemunhas, o documento particular serve de título executivo extrajudicial (CPC, art. 784, III).
 */

const UN = ['', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const DEZ = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const CEN = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];
function ate999(n: number): string {
  if (n === 100) return 'cem';
  const c = Math.floor(n / 100), r = n % 100;
  const d = r < 20 ? UN[r]! : [DEZ[Math.floor(r / 10)], UN[r % 10]].filter(Boolean).join(' e ');
  return [CEN[c], d].filter(Boolean).join(' e ');
}
function inteiro(n: number): string {
  if (n === 0) return 'zero';
  const mi = Math.floor(n / 1e6), mil = Math.floor((n % 1e6) / 1000), r = n % 1000;
  const parts: string[] = [];
  if (mi) parts.push(mi === 1 ? 'um milhão' : `${ate999(mi)} milhões`);
  if (mil) parts.push(mil === 1 ? 'mil' : `${ate999(mil)} mil`);
  if (r) parts.push(ate999(r));
  // "mil e quinhentos", "dois mil e cem", mas "mil cento e dez"
  if (parts.length > 1 && r && (r < 100 || r % 100 === 0)) return `${parts.slice(0, -1).join(' ')} e ${parts[parts.length - 1]}`;
  return parts.join(' ');
}
/** valor em reais por extenso (ex.: 1.250,50 → "mil duzentos e cinquenta reais e cinquenta centavos") */
export function reaisPorExtenso(v: string | number): string {
  const cents = Math.round(Number(v) * 100);
  const r = Math.floor(cents / 100), c = cents % 100;
  const rs = r ? `${inteiro(r)}${r % 1e6 === 0 ? ' de' : ''} ${r === 1 ? 'real' : 'reais'}` : '';
  const cs = c ? `${inteiro(c)} ${c === 1 ? 'centavo' : 'centavos'}` : '';
  return [rs, cs].filter(Boolean).join(' e ') || 'zero real';
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000) + 1;

/** Opções para o termo gerado no caixa (venda do caixa, em vez de pedido de venda a cliente). */
export interface TermOptions { docLabel?: string; payText?: string; address?: string | null; rg?: string | null; /** pago pelo cliente (produtos + aluguel), quando se sabe: ex. venda do caixa */ paid?: { cents: number; detail: string } | null }

export function printCartRentalTerm(s: MirrorSale, opts: TermOptions = {}) {
  const rent = s.cart_rental;
  if (!rent) return;
  const label = opts.docLabel ?? 'pedido de venda';
  const art = opts.docLabel ? 'à' : 'ao'; // "à venda do caixa" / "ao pedido de venda"
  const de = opts.docLabel ? 'da' : 'do';
  const c = s.company;
  const lessor = esc(c.name || c.tradeName || 'LOCADORA');
  const lessee = esc(s.legal_name || s.client_name);
  const addr = [s.client_street, s.client_number || (s.client_street ? 'S/N' : ''), s.client_complement].filter(Boolean).join(', ');
  const fullAddr = opts.address ?? [addr, s.client_district, [s.client_city, s.client_uf].filter(Boolean).join('/'), s.client_cep ? `CEP ${cep(s.client_cep)}` : ''].filter(Boolean).join(' — ');
  const until = rent.expected_return || rent.started_on;
  const days = daysBetween(rent.started_on, until);
  const cartLabel = [`Carrinho ${rent.cart_code}`, rent.cart_name && rent.cart_name !== rent.cart_code ? rent.cart_name : ''].filter(Boolean).join(' — ');
  const inst = rent.in_nfe ? [] : rent.installments ?? [];
  const city = (c.city || '').split(/\s*[-/]\s*/)[0] || s.client_city || '';
  const items = s.items.map((i, k) => `<tr><td class="c">${k + 1}</td><td>${esc(i.description)}</td><td class="c">${esc(i.unit)}</td><td class="r">${qty(i.quantity)}</td><td class="r">${money(i.net_amount)}</td></tr>`).join('');
  const payText = opts.payText ? esc(opts.payText) : rent.in_nfe
    ? `O valor está incluído no pedido de venda nº ${esc(s.number)}, como outras despesas acessórias da nota fiscal, e será pago nas mesmas condições do pedido.`
    : inst.length
      ? `Pagamento em ${inst.length === 1 ? 'parcela única' : `${inst.length} parcelas`}: ${inst.map((p) => `R$ ${money(p.amount)} em ${ymdBR(p.due_date)}`).join('; ')}.`
      : 'Pagamento à vista, na data da entrega do carrinho.';
  const condition = ['Estrutura, rodas e freio', 'Caixa térmica e tampas', 'Limpeza e higienização', 'Identificação visual (adesivos e pintura)', 'Sombrite (1 unidade)', 'Base do sombrite (1 unidade)'];
  const cancelled = rent.cancelled || s.status === 'cancelada';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Termo de locação de carrinho — ${esc(label)} ${esc(s.number)}</title><style>
    @page { size: A4 portrait; margin: 13mm 14mm; }
    * { box-sizing: border-box; }
    body { font: 10.4px/1.38 Arial, Helvetica, sans-serif; color: #111; margin: 0; }
    h1 { font-size: 15px; margin: 0; text-align: center; letter-spacing: .3px; }
    .sub { text-align: center; font-size: 10px; margin: 2px 0 8px; }
    h2 { font-size: 10.3px; text-transform: uppercase; letter-spacing: .4px; margin: 8px 0 3px; border-bottom: 1.5px solid #111; padding-bottom: 1px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1px 18px; }
    .f .l { font-size: 8.5px; text-transform: uppercase; color: #555; }
    table { width: 100%; border-collapse: collapse; font-size: inherit; }
    .items th { font-size: 8.5px; text-transform: uppercase; text-align: left; border-bottom: 1.2px solid #111; padding: 2px 3px; }
    .items th.r, .r { text-align: right; white-space: nowrap; } .items th.c, .c { text-align: center; }
    .items td { border-bottom: 1px solid #ddd; padding: 2px 3px; }
    .chk { display: grid; grid-template-columns: 1fr 1fr; gap: 0; border: 1px solid #999; border-width: 1px 0 0 1px; }
    .chk div { border: 1px solid #999; border-width: 0 1px 1px 0; padding: 2px 5px; display: flex; justify-content: space-between; } .chk b { white-space: nowrap; }
    ol { margin: 2px 0 0 16px; padding: 0; } li { margin-bottom: 2px; text-align: justify; }
    .box { border: 1.5px solid #111; padding: 6px 9px; margin-top: 6px; }
    .when { margin: 8px 0 2px; text-align: right; }
    .signs { display: grid; grid-template-columns: 1fr 1fr; gap: 26px 34px; margin-top: 24px; page-break-inside: avoid; }
    .line { border-top: 1px solid #111; padding-top: 2px; font-size: 9.3px; text-align: center; }
    .ret { margin-top: 12px; border: 1.5px dashed #555; padding: 6px 9px; page-break-inside: avoid; font-size: 10px; }
    .ret .lines { display: grid; grid-template-columns: 1fr 1fr; gap: 22px 30px; margin-top: 20px; }
    .wm { position: fixed; top: 40%; left: 0; right: 0; text-align: center; font-size: 58px; font-weight: bold; color: rgba(200,0,0,.15); transform: rotate(-25deg); }
  </style></head><body>
    ${cancelled ? '<div class="wm">LOCAÇÃO CANCELADA</div>' : ''}
    <h1>TERMO DE ENTREGA E LOCAÇÃO DE CARRINHO</h1>
    <div class="sub">Vinculado ${art} ${esc(label)} nº <b>${esc(s.number)}</b>${rent.rental_number ? ` · Locação nº <b>${esc(String(rent.rental_number))}</b>` : ''}</div>

    <h2>Locadora</h2>
    <div class="grid">
      ${row('Razão social', `<b>${lessor}</b>`)}
      ${row('CNPJ', esc(doc(c.document)))}
      ${row('Endereço', esc([c.address, c.city].filter(Boolean).join(' — ')))}
      ${row('Telefone', esc(c.phone))}
    </div>

    <h2>Locatário(a)</h2>
    <div class="grid">
      ${row('Nome / razão social', `<b>${lessee}</b>`)}
      ${digits(s.client_document) || !opts.rg ? row('CNPJ / CPF', esc(doc(s.client_document))) : ''}
      ${opts.rg ? row('RG', esc(opts.rg)) : ''}
      ${row('Endereço', esc(fullAddr))}
      ${row('Telefone', esc(s.client_phone))}
      ${row('E-mail', esc(s.client_email))}
    </div>

    <h2>Objeto, período e valor</h2>
    <div class="grid">
      ${row('Bem locado', `<b>${esc(cartLabel)}</b>, acompanhado de <b>1 sombrite e 1 base do sombrite</b>`)}
      ${row('Entrega do carrinho', `<b>${ymdBR(rent.started_on)}</b>${s.delivered ? ' — entregue pela locadora no endereço do(a) locatário(a)' : ' — retirado pelo(a) locatário(a) na loja'}`)}
      ${row('Devolução', `<b>${ymdBR(until)}</b> (${days} ${days === 1 ? 'dia' : 'dias'} de locação)`)}
      ${row('Valor da locação', `<b>R$ ${money(rent.amount)}</b> (${esc(reaisPorExtenso(rent.amount))})`)}
      ${Number(rent.freight ?? 0) > 0 ? row('Frete (entrega e retirada)', `<b>R$ ${money(rent.freight!)}</b> (${esc(reaisPorExtenso(rent.freight!))}) — total locação + frete: <b>R$ ${money((Math.round(Number(rent.amount) * 100 + Number(rent.freight) * 100) / 100).toFixed(2))}</b>`) : ''}
    </div>
    <div style="margin-top:3px">${payText}</div>

    <h2>Estado do carrinho na entrega</h2>
    <div class="chk">${condition.map((x) => `<div><span>${x}</span><b>✔ Ótimo estado</b></div>`).join('')}</div>
    <div class="box">O(A) LOCATÁRIO(A) declara que recebeu o carrinho acima descrito, com o sombrite e a base do sombrite, <b>em ótimas condições de uso, conservação, funcionamento e
      limpeza, sem avarias aparentes</b>, depois de examiná-los, e se obriga a devolvê-los no mesmo estado, ressalvado apenas o desgaste natural do uso regular.</div>

    <h2>${opts.docLabel ? 'Venda vinculada' : 'Pedido vinculado'} (produtos para comercialização no carrinho)</h2>
    <table class="items"><thead><tr><th class="c" style="width:5%">#</th><th>Produto</th><th class="c" style="width:7%">Un.</th><th class="r" style="width:10%">Qtd.</th><th class="r" style="width:14%">Total (R$)</th></tr></thead>
      <tbody>${items}</tbody>
      <tfoot><tr><td colspan="4" class="r"><b>Total ${de} ${esc(label)} nº ${esc(s.number)}</b></td><td class="r"><b>${money(s.net_amount)}</b></td></tr></tfoot></table>

    ${(() => {
      // valor total de tudo: produtos + aluguel + frete (na NF-e com o carrinho dentro da nota, o total da venda já inclui o aluguel)
      const rc = Math.round(Number(rent.amount ?? 0) * 100); const fc = Math.round(Number(rent.freight ?? 0) * 100);
      const vc = Math.round(Number(s.net_amount ?? 0) * 100);
      const prodC = rent.in_nfe ? Math.max(vc - rc - fc, 0) : vc;
      const totalC = rent.in_nfe ? vc : vc + rc + fc;
      const br = (c: number) => (c / 100).toFixed(2);
      return `<h2>Valor total (produtos + locação)</h2>
    <table class="items" data-term-total><tbody>
      <tr><td>Produtos ${opts.docLabel ? 'da venda vinculada' : 'do pedido vinculado'}</td><td class="r">R$ ${money(br(prodC))}</td></tr>
      <tr><td>Locação do carrinho${rent.in_nfe ? ' (na nota fiscal, como outras despesas)' : ''}</td><td class="r">R$ ${money(br(rc))}</td></tr>
      ${fc > 0 ? `<tr><td>Frete (entrega e retirada)</td><td class="r">R$ ${money(br(fc))}</td></tr>` : ''}
      <tr><td><b>TOTAL GERAL</b></td><td class="r"><b>R$ ${money(br(totalC))}</b></td></tr>
      ${opts.paid ? `<tr><td>Pago pelo(a) locatário(a)${opts.paid.detail ? ` — ${esc(opts.paid.detail)}` : ''}</td><td class="r"><b>R$ ${money(br(opts.paid.cents))}</b></td></tr>
        ${totalC - opts.paid.cents > 0 ? `<tr><td>A pagar</td><td class="r"><b>R$ ${money(br(totalC - opts.paid.cents))}</b></td></tr>` : ''}` : ''}
    </tbody></table>
    <div style="margin-top:2px">Total geral: <b>R$ ${money(br(totalC))}</b> (${esc(reaisPorExtenso(br(totalC)))}).</div>`;
    })()}

    <h2>Condições</h2>
    <ol>
      <li>A LOCADORA cede ao(à) LOCATÁRIO(A), por tempo determinado e mediante o valor acima, o uso e gozo do carrinho descrito, com o sombrite e a base do sombrite que o acompanham, destinado à comercialização dos produtos ${opts.docLabel ? 'da venda vinculada' : 'do pedido vinculado'} (Código Civil, art. 565).</li>
      <li>O(A) LOCATÁRIO(A) se obriga a usar o carrinho apenas para o fim combinado, a tratá-lo com o mesmo cuidado como se fosse seu, a pagar pontualmente o aluguel e a restituí-lo, ao fim da locação, no estado em que o recebeu (CC, art. 569).</li>
      <li>É proibido ceder, emprestar ou sublocar o carrinho, ou retirá-lo do local de uso informado, sem autorização por escrito da LOCADORA.</li>
      <li>Danos, avarias, furto, roubo ou extravio do carrinho, do sombrite ou da base do sombrite ocorridos durante a locação são de responsabilidade do(a) LOCATÁRIO(A), que pagará o conserto ou a reposição pelo valor de mercado, salvo o desgaste natural do uso regular.</li>
      <li>Não devolvido o carrinho na data prevista, o(a) LOCATÁRIO(A) pagará o aluguel proporcional de cada dia excedente e responderá pelos danos que ele sofrer, ainda que por caso fortuito (CC, art. 575).</li>
      <li>Na devolução, o carrinho será vistoriado na presença das partes; as diferenças encontradas serão registradas no campo "Devolução" abaixo.</li>
      <li>As partes elegem o foro do domicílio da LOCADORA para dirimir eventuais questões deste termo.</li>
    </ol>

    <div class="when">${esc(city ? `${city}, ` : '')}${ymdBR(rent.started_on)}.</div>
    <div class="signs">
      <div class="line"><b>${lessor}</b><br>LOCADORA</div>
      <div class="line"><b>${lessee}</b><br>LOCATÁRIO(A) — ${esc(doc(s.client_document)) || (opts.rg ? `RG ${esc(opts.rg)}` : 'CPF/CNPJ')}</div>
      <div class="line">Testemunha 1 — nome e CPF</div>
      <div class="line">Testemunha 2 — nome e CPF</div>
    </div>

    <div class="ret"><b>DEVOLUÇÃO</b> (preencher no recebimento do carrinho) — Data: ____/____/______ &nbsp;&nbsp;
      ☐ Carrinho, sombrite e base devolvidos em ótimas condições &nbsp;&nbsp; ☐ Devolvido com avarias (descrever): ________________________________________________
      <div class="lines"><div class="line">Recebido por (LOCADORA)</div><div class="line">Entregue por (LOCATÁRIO(A))</div></div>
    </div>
    ${digits(s.client_document) || opts.rg ? '' : '<div style="margin-top:6px;font-size:9px;color:#a00">Atenção: cliente sem CPF/CNPJ no cadastro. Complete o cadastro antes de colher a assinatura.</div>'}
  </body></html>`;
  printHtml(html);
}
