import { api, errorMessage } from '../lib/api';
import { printHtml } from '../lib/print';
import { barcode128C } from './sale-mirror';

/** Dados do DANFE lidos do XML autorizado (ver API: /fiscal/documents/:id/danfe-data). */
export interface DanfeData {
  ambiente: '1' | '2';
  chave: string; numero: string; serie: string; tipo: string; natureza: string; emissao: string; saida: string | null;
  protocolo: string | null; protocoloEm: string | null; crt: string | null;
  emit: { nome: string; fantasia: string | null; doc: string; ie: string | null; iest: string | null; endereco: string; bairro: string | null; municipio: string; uf: string; cep: string | null; fone: string | null };
  dest: { nome: string; doc: string; ie: string | null; endereco: string; bairro: string | null; municipio: string; uf: string; cep: string | null; fone: string | null };
  dups: { numero: string; vencimento: string; valor: string }[];
  total: Record<'vBC' | 'vICMS' | 'vBCST' | 'vST' | 'vProd' | 'vFrete' | 'vSeg' | 'vDesc' | 'vOutro' | 'vIPI' | 'vNF' | 'vPIS' | 'vCOFINS' | 'vTotTrib' | 'vII', string>;
  transp: { modFrete: string; nome: string | null; doc: string | null; ie: string | null; endereco: string | null; municipio: string | null; uf: string | null; placa: string | null; placaUf: string | null; antt: string | null;
    volumes: { qtd: string | null; especie: string | null; marca: string | null; numeracao: string | null; pesoB: string | null; pesoL: string | null } | null };
  itens: { codigo: string; ean: string | null; descricao: string; ncm: string; cst: string; cfop: string; un: string; qtd: string; vUnit: string; vTotal: string; vDesc: string; vBC: string; vICMS: string; vIPI: string; pICMS: string; pIPI: string }[];
  infCpl: string | null; infFisco: string | null;
}

const esc = (s: string | null | undefined) => (s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const m2 = (v: string | number | null | undefined) => Number(v ?? 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const m4 = (v: string) => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const dt = (iso: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
const hr = (iso: string | null) => (iso && iso.length >= 19 ? iso.slice(11, 19) : '');
const docF = (d: string | null) => !d ? '' : d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : d;
const cepF = (c: string | null) => (c && c.length === 8 ? `${c.slice(0, 5)}-${c.slice(5)}` : c ?? '');
const num9 = (n: string) => n.padStart(9, '0').replace(/(\d{3})(\d{3})(\d{3})/, '$1.$2.$3');
const MOD: Record<string, string> = { '0': '0-Remetente', '1': '1-Destinatário', '2': '2-Terceiros', '3': '3-Próprio Remetente', '4': '4-Próprio Destinatário', '9': '9-Sem Transporte' };
const c = (label: string, value: string, extra = '') => `<td ${extra}><div class="l">${label}</div><div class="v">${value || '&nbsp;'}</div></td>`;
const cr = (label: string, value: string, extra = '') => `<td ${extra}><div class="l">${label}</div><div class="v r">${value || '&nbsp;'}</div></td>`;

/** DANFE em layout clássico (retrato), desenhado a partir do XML autorizado. Imprimir ou "Salvar como PDF". */
export function danfeHtml(d: DanfeData, cancelled = false): string {
  const n = num9(d.numero);
  const e = d.emit; const t = d.total;
  const homolog = d.ambiente === '2';
  const items = d.itens.map((i) => `<tr>
    <td class="c">${esc(i.codigo)}</td><td class="desc">${esc(i.descricao)}${i.ean ? `<br>${esc(i.ean)}` : ''}</td><td class="c">${esc(i.ncm)}</td><td class="c">${esc(i.cst)}</td><td class="c">${esc(i.cfop)}</td><td class="c">${esc(i.un)}</td>
    <td class="r">${m4(i.qtd)}</td><td class="r">${m2(i.vUnit)}</td><td class="r">${m2(i.vTotal)}</td><td class="r">${m2(i.vBC)}</td><td class="r">${m2(i.vICMS)}</td><td class="r">${m2(i.vIPI)}</td><td class="r">${m2(i.pICMS)}</td><td class="r">${m2(i.pIPI)}</td></tr>`).join('');
  const dups = d.dups.map((x) => `<td class="dup"><div><span>Num.</span><b>${esc(x.numero)}</b></div><div><span>Venc.</span><b>${dt(x.vencimento)}</b></div><div><span>Valor</span><b>R$ ${m2(x.valor)}</b></div></td>`).join('');
  const v = d.transp.volumes;
  const wm = cancelled ? 'NF-e CANCELADA' : homolog ? 'SEM VALOR FISCAL' : '';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>DANFE ${esc(n)}</title><style>
    @page { size: A4 portrait; margin: 7mm; }
    * { box-sizing: border-box; } body { font-family: 'Times New Roman', Times, serif; color: #000; margin: 0; font-size: 9px; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    td, th { border: 1px solid #000; padding: 1px 3px; vertical-align: top; overflow: hidden; }
    .l { font-size: 6px; text-transform: uppercase; font-family: Arial, sans-serif; }
    .v { font-size: 9.5px; font-weight: bold; min-height: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .r { text-align: right; } .c { text-align: center; }
    .sec { font-size: 7.5px; font-weight: bold; text-transform: uppercase; margin: 4px 0 1px; font-family: Arial, sans-serif; }
    .danfe { text-align: center; } .danfe b.t { font-size: 15px; display: block; }
    .es { display: inline-block; border: 1px solid #000; padding: 0 5px; font-size: 13px; font-weight: bold; margin-left: 6px; }
    .emit { text-align: center; } .emit .nm { font-size: 13px; font-weight: bold; margin-top: 10px; }
    .key { font-size: 10px; font-weight: bold; text-align: center; letter-spacing: .4px; }
    .items { margin-top: 0; } .items th { font-size: 6px; font-weight: normal; text-transform: uppercase; font-family: Arial, sans-serif; }
    .items td { font-size: 8px; border-top: 0; border-bottom: 1px dashed #777; } .items td.desc { white-space: normal; }
    .dupl { width: auto; } .dup { width: 105px; font-size: 7.5px; } .dup div { display: flex; justify-content: space-between; } .dup span { font-size: 6.5px; }
    .wm { position: fixed; top: 40%; left: 0; right: 0; text-align: center; font-size: 54px; font-weight: bold; color: rgba(0,0,0,.12); transform: rotate(-30deg); pointer-events: none; font-family: Arial, sans-serif; }
    .stub td { height: 24px; }
  </style></head><body>
    ${wm ? `<div class="wm">${wm}</div>` : ''}
    <table class="stub"><tr>
      <td colspan="2" style="width:80%"><div class="l" style="font-size:7px">Recebemos de ${esc(e.nome)} os produtos e/ou serviços constantes da nota fiscal eletrônica indicada abaixo. Emissão: ${dt(d.emissao)} Valor total: R$ ${m2(t.vNF)} Destinatário: ${esc(d.dest.nome)} - ${esc(d.dest.endereco)} ${esc(d.dest.bairro)} ${esc(d.dest.municipio)}-${esc(d.dest.uf)}</div></td>
      <td rowspan="2" class="danfe" style="width:20%"><b class="t">NF-e</b><b>Nº. ${n}</b><br><b>Série ${esc(d.serie.padStart(3, '0'))}</b></td>
    </tr><tr>${c('Data de recebimento', '', 'style="width:22%"')}${c('Identificação e assinatura do recebedor', '')}</tr></table>
    <div style="border-top:1px dashed #000;margin:4px 0"></div>
    <table><tr>
      <td style="width:40%" class="emit" rowspan="3"><div class="l" style="text-align:center;font-style:italic">Identificação do emitente</div>
        <div class="nm">${esc(e.nome)}</div><div>${esc(e.endereco)}</div><div>${esc(e.bairro)} - ${esc(cepF(e.cep))}</div><div>${esc(e.municipio)} - ${esc(e.uf)}${e.fone ? ` Fone/Fax: ${esc(e.fone)}` : ''}</div></td>
      <td style="width:17%" class="danfe" rowspan="3"><b class="t">DANFE</b><div>Documento Auxiliar da Nota Fiscal Eletrônica</div>
        <div style="margin-top:4px;text-align:left;padding-left:6px">0 - ENTRADA<br>1 - SAÍDA <span class="es">${esc(d.tipo)}</span></div><b>Nº. ${n}</b><br><b>Série ${esc(d.serie.padStart(3, '0'))}</b><div><i>Folha 1/1</i></div></td>
      <td style="width:43%;padding:3px 6px">${barcode128C(d.chave, 36)}</td>
    </tr><tr><td><div class="l">Chave de acesso</div><div class="key">${esc(d.chave.replace(/(\d{4})/g, '$1 ').trim())}</div></td></tr>
    <tr><td class="c" style="font-size:8.5px">Consulta de autenticidade no portal nacional da NF-e<br>www.nfe.fazenda.gov.br/portal ou no site da Sefaz Autorizadora</td></tr></table>
    <table><tr>${c('Natureza da operação', esc(d.natureza), 'style="width:57%"')}${c('Protocolo de autorização de uso', d.protocolo ? `${esc(d.protocolo)} - ${dt(d.protocoloEm)} ${hr(d.protocoloEm)}` : '')}</tr></table>
    <table><tr>${c('Inscrição estadual', esc(e.ie), 'style="width:33%"')}${c('Inscrição estadual do subst. tribut.', esc(e.iest), 'style="width:34%"')}${c('CNPJ / CPF', esc(docF(e.doc)))}</tr></table>

    <div class="sec">Destinatário / remetente</div>
    <table><tr>${c('Nome / razão social', esc(d.dest.nome), 'style="width:60%"')}${c('CNPJ / CPF', esc(docF(d.dest.doc)), 'style="width:22%"')}${c('Data da emissão', dt(d.emissao))}</tr></table>
    <table><tr>${c('Endereço', esc(d.dest.endereco), 'style="width:48%"')}${c('Bairro / distrito', esc(d.dest.bairro), 'style="width:22%"')}${c('CEP', esc(cepF(d.dest.cep)), 'style="width:12%"')}${c('Data da saída/entrada', dt(d.saida ?? d.emissao))}</tr></table>
    <table><tr>${c('Município', esc(d.dest.municipio), 'style="width:36%"')}${c('UF', esc(d.dest.uf), 'style="width:5%"')}${c('Fone / fax', esc(d.dest.fone), 'style="width:17%"')}${c('Inscrição estadual', esc(d.dest.ie), 'style="width:24%"')}${c('Hora da saída/entrada', hr(d.saida ?? d.emissao))}</tr></table>

    ${dups ? `<div class="sec">Fatura / duplicata</div><table class="dupl" style="width:auto"><tr>${dups}</tr></table>` : ''}

    <div class="sec">Cálculo do imposto</div>
    <table><tr>${cr('Base de cálc. do ICMS', m2(t.vBC))}${cr('Valor do ICMS', m2(t.vICMS))}${cr('Base de cálc. ICMS S.T.', m2(t.vBCST))}${cr('Valor do ICMS subst.', m2(t.vST))}${cr('V. imp. importação', m2(t.vII))}${cr('Valor do PIS', m2(t.vPIS))}${cr('V. total produtos', m2(t.vProd))}</tr>
    <tr>${cr('Valor do frete', m2(t.vFrete))}${cr('Valor do seguro', m2(t.vSeg))}${cr('Desconto', m2(t.vDesc))}${cr('Outras despesas', m2(t.vOutro))}${cr('Valor total IPI', m2(t.vIPI))}${cr('Valor da COFINS', m2(t.vCOFINS))}${cr('V. total da nota', m2(t.vNF))}</tr>
    <tr>${cr('V. tot. trib.', m2(t.vTotTrib))}<td colspan="6" style="border:0"></td></tr></table>

    <div class="sec">Transportador / volumes transportados</div>
    <table><tr>${c('Nome / razão social', esc(d.transp.nome), 'style="width:32%"')}${c('Frete', MOD[d.transp.modFrete] ?? d.transp.modFrete, 'style="width:15%"')}${c('Código ANTT', esc(d.transp.antt))}${c('Placa do veículo', esc(d.transp.placa))}${c('UF', esc(d.transp.placaUf), 'style="width:5%"')}${c('CNPJ / CPF', esc(docF(d.transp.doc)), 'style="width:17%"')}</tr></table>
    <table><tr>${c('Endereço', esc(d.transp.endereco), 'style="width:47%"')}${c('Município', esc(d.transp.municipio), 'style="width:26%"')}${c('UF', esc(d.transp.uf), 'style="width:5%"')}${c('Inscrição estadual', esc(d.transp.ie))}</tr></table>
    <table><tr>${c('Quantidade', esc(v?.qtd))}${c('Espécie', esc(v?.especie))}${c('Marca', esc(v?.marca))}${c('Numeração', esc(v?.numeracao))}${c('Peso bruto', esc(v?.pesoB))}${c('Peso líquido', esc(v?.pesoL))}</tr></table>

    <div class="sec">Dados dos produtos / serviços</div>
    <table class="items"><thead><tr>
      <th style="width:7%">Código produto</th><th style="width:27%">Descrição do produto / serviço</th><th style="width:7%">NCM/SH</th><th style="width:5%">O/CSOSN</th><th style="width:5%">CFOP</th><th style="width:4%">UN</th>
      <th style="width:7%">Quant</th><th style="width:6%">Valor unit</th><th style="width:7%">Valor total</th><th style="width:5.5%">B.cálc ICMS</th><th style="width:5%">Valor ICMS</th><th style="width:5%">Valor IPI</th><th style="width:4.5%">Alíq. ICMS</th><th style="width:4%">Alíq. IPI</th>
    </tr></thead><tbody>${items}${d.itens.length < 22 ? `<tr><td colspan="14" style="height:${(22 - d.itens.length) * 15}px;border-bottom:1px solid #000"></td></tr>` : ''}</tbody></table>

    <div class="sec">Dados adicionais</div>
    <table><tr><td style="width:65%;height:80px"><div class="l">Informações complementares</div><div style="font-size:8px">${esc(d.infCpl)}</div></td>
      <td><div class="l">Reservado ao fisco</div><div style="font-size:8px">${esc(d.infFisco)}</div></td></tr></table>
  </body></html>`;
  return html;
}

export function printDanfe(d: DanfeData, cancelled = false) { printHtml(danfeHtml(d, cancelled)); }

/** Busca os dados do XML autorizado e abre o DANFE clássico para imprimir/salvar em PDF. */
export async function openDanfe(documentId: string, cancelled = false) {
  try { printDanfe(await api.get<DanfeData>(`/fiscal/documents/${documentId}/danfe-data`), cancelled); }
  catch (err) { window.alert(`Não foi possível gerar o DANFE: ${errorMessage(err)}`); }
}
