/**
 * Gera os DANFEs FICTÍCIOS usados nos testes da importação de NF-e por PDF (dados inventados, nenhum dado real).
 * Uso (precisa do Playwright/Chromium): node test/fixtures/gerar-danfe-ficticio.cjs
 * Saída: test/fixtures/danfe-ficticio-{classico,ibs,homologacao,divergente,fabrica}.pdf
 */
const { chromium } = require('playwright');
const path = require('path');

function dv(k43) { let s = 0, w = 2; for (let i = k43.length - 1; i >= 0; i--) { s += Number(k43[i]) * w; w = w === 9 ? 2 : w + 1; } const r = s % 11; return r < 2 ? 0 : 11 - r; }
const k43 = '53' + '2612' + '11444777000161' + '55' + '001' + '000001234' + '1' + '12345678';
const KEY = k43 + dv(k43);
const KEYF = KEY.match(/.{4}/g).join(' ');

// [x, y (base, pdf), tamanho, texto]
const head = [
  [22, 816, 5, 'RECEBEMOS DE DISTRIBUIDORA FICTICIA DE GELADOS LTDA OS PRODUTOS E/OU SERVIÇOS CONSTANTES DA NOTA FISCAL ELETRÔNICA INDICADA ABAIXO.'],
  [508, 811, 7, 'NF-e'], [497, 802, 7, 'Nº. 000.001.234'], [506, 795, 7, 'Série 001'],
  [97, 774, 5, 'IDENTIFICAÇÃO DO EMITENTE'],
  [40, 756, 8, 'DISTRIBUIDORA FICTICIA DE GELADOS LTDA'],
  [40, 747, 6, 'Rua das Palmeiras Ficticia, 100'], [40, 740, 6, 'Setor Industrial - 72000-000'], [40, 732, 6, 'Brasília - DF Fone/Fax: 6130000000'],
  [270, 768, 9, 'DANFE'], [250, 759, 6, 'Documento Auxiliar da Nota'], [266, 751, 6, 'Fiscal Eletrônica'],
  [249, 741, 6, '0 - ENTRADA'], [249, 729, 6, '1 - SAÍDA'], [289, 729, 7, '1'],
  [339, 735, 5, 'CHAVE DE ACESSO'], [356, 727, 6, KEYF],
  [22, 696, 5, 'NATUREZA DA OPERAÇÃO'], [22, 690, 6, 'VENDA DE MERCADORIA'],
  [339, 696, 5, 'PROTOCOLO DE AUTORIZAÇÃO DE USO'], [339, 690, 6, '153260000999999 - 10/12/2026 10:15:00'],
  [22, 680, 5, 'INSCRIÇÃO ESTADUAL'], [22, 673, 6, '0700000000100'],
  [206, 680, 5, 'INSCRIÇÃO ESTADUAL DO SUBST. TRIBUT.'],
  [394, 680, 5, 'CNPJ / CPF'], [394, 673, 6, '11.444.777/0001-61'],
  [19, 660, 6, 'DESTINATÁRIO / REMETENTE'],
  [22, 653, 5, 'NOME / RAZÃO SOCIAL'], [22, 646, 6, 'SORVETERIA FICTICIA LTDA'],
  [355, 653, 5, 'CNPJ / CPF'], [355, 646, 6, '45.723.174/0001-10'],
  [478, 653, 5, 'DATA DA EMISSÃO'], [478, 646, 6, '10/12/2026'],
  [19, 600, 6, 'FATURA / DUPLICATA'],
  [22, 592, 5, 'Num.'], [88, 591, 6, '001'], [150, 591, 6, '002'],
  [22, 585, 5, 'Venc.'], [70, 585, 6, '25/12/2026'], [132, 585, 6, '09/01/2027'],
  [22, 579, 5, 'Valor'], [68, 578, 6, 'R$ 150,00'], [130, 578, 6, 'R$ 141,50'],
];
const totalsClassic = [
  [19, 567, 6, 'CÁLCULO DO IMPOSTO'],
  [22, 559, 5, 'BASE DE CÁLC. DO ICMS'], [84, 552, 6, '0,00'], [102, 559, 5, 'VALOR DO ICMS'], [163, 552, 6, '0,00'],
  [260, 559, 5, 'VALOR DO ICMS SUBST.'], [322, 552, 6, '0,00'], [419, 559, 5, 'VALOR DO PIS'], [480, 552, 6, '0,00'],
  [498, 559, 5, 'V. TOTAL PRODUTOS'], [541, 552, 6, '286,50'],
  [22, 543, 5, 'VALOR DO FRETE'], [84, 537, 6, '10,00'], [102, 543, 5, 'VALOR DO SEGURO'], [163, 537, 6, '0,00'],
  [181, 543, 5, 'DESCONTO'], [243, 537, 6, '5,00'], [260, 543, 5, 'OUTRAS DESPESAS'], [322, 537, 6, '0,00'],
  [340, 543, 5, 'VALOR TOTAL IPI'], [401, 537, 6, '0,00'], [419, 543, 5, 'VALOR DA COFINS'], [480, 537, 6, '0,00'],
  [498, 543, 5, 'V. TOTAL DA NOTA'], [541, 537, 6, '291,50'],
];
const itemsClassic = [
  [19, 448, 6, 'DADOS DOS PRODUTOS / SERVIÇOS'],
  [30, 441, 5, 'CÓDIGO'], [28, 436, 5, 'PRODUTO'], [94, 441, 5, 'DESCRIÇÃO DO PRODUTO / SERVIÇO'], [221, 441, 5, 'NCM/SH'], [253, 441, 5, 'O/CSOSN'],
  [286, 441, 5, 'CFOP'], [314, 441, 5, 'UN'], [340, 441, 5, 'QUANT'], [374, 444, 5, 'VALOR'], [376, 438, 5, 'UNIT'], [406, 444, 5, 'VALOR'], [407, 438, 5, 'TOTAL'],
  [448, 441, 5, 'B.CÁLC'], [450, 436, 5, 'ICMS'], [478, 441, 5, 'VALOR'], [479, 436, 5, 'ICMS'], [502, 441, 5, 'VALOR IPI'],
  // item 1: descrição em 2 linhas + GTIN na linha de baixo
  [30, 428, 6, 'F-101'], [62, 428, 6, 'PICOLE FICTICIO DE MORANGO'], [62, 421, 6, 'CAIXA COM 24 UNIDADES'], [62, 414, 6, '7899990312452'],
  [218, 428, 6, '21050010'], [258, 428, 6, '0102'], [286, 428, 6, '5102'], [313, 428, 6, 'CX'], [342, 428, 6, '3,0000'], [384, 428, 6, '48,5000'], [414, 428, 6, '145,50'], [458, 428, 6, '0,00'], [486, 428, 6, '0,00'], [514, 428, 6, '0,00'],
  // item 2: sem GTIN
  [30, 405, 6, 'F-202'], [62, 405, 6, 'POTE FICTICIO DE CHOCOLATE 2L'],
  [218, 405, 6, '21050010'], [258, 405, 6, '0102'], [286, 405, 6, '5102'], [313, 405, 6, 'UN'], [342, 405, 6, '6,0000'], [388, 405, 6, '23,50'], [414, 405, 6, '141,00'], [458, 405, 6, '0,00'], [486, 405, 6, '0,00'], [514, 405, 6, '0,00'],
  [19, 158, 6, 'DADOS ADICIONAIS'], [22, 150, 5, 'INFORMAÇÕES COMPLEMENTARES'], [22, 144, 5, 'Documento fictício gerado para testes automatizados.'],
];
// modelo com IBS/CBS (sem coluna de código; NCM e unidade entre colchetes)
const totalsIbs = [
  [18, 523, 6, 'TOTAL DOS PRODUTOS E TOTAL DA NOTA'],
  [18, 512, 5, 'VALOR TOTAL DOS PRODUTOS'], [18, 504, 6, '286,50'], [131, 512, 5, 'VALOR DO FRETE'], [131, 504, 6, '10,00'],
  [244, 512, 5, 'VALOR DO SEGURO'], [244, 504, 6, '0,00'], [358, 512, 5, 'DESCONTO'], [358, 504, 6, '5,00'], [471, 512, 5, 'OUTRAS DESPESAS ACESSÓRIAS'], [471, 504, 6, '0,00'],
  [18, 493, 5, 'VALOR TOTAL DA NOTA'], [18, 485, 6, '291,50'],
];
const itemsIbs = [
  [18, 343, 6, 'DADOS DOS PRODUTOS / SERVIÇOS'],
  [18, 332, 5, 'DESCRIÇÃO DO PRODUTO / SERVIÇO'], [151, 332, 5, 'CST /'], [151, 325, 5, 'CFOP'], [185, 332, 5, 'QTD / UN'], [227, 332, 5, 'VLR UNIT'], [270, 332, 5, 'VLR TOTAL'],
  [328, 332, 5, 'BASES DE'], [328, 325, 5, 'CÁLCULO'], [410, 332, 5, 'ALÍQUOTAS'], [496, 332, 5, 'VALOR DOS TRIBUTOS'],
  [18, 314, 6, 'PICOLE FICTICIO DE MORANGO'], [18, 308, 6, 'CAIXA COM 24 UNIDADES'], [18, 301, 6, '[NCM 21050010]'],
  [142, 313, 5, 'CST'], [164, 313, 5, '0102'], [142, 306, 5, 'CFOP'], [164, 306, 5, '5102'], [189, 314, 6, '3,0000'], [193, 308, 6, '[CX]'], [233, 314, 6, '48,5000'], [280, 314, 6, '145,50'],
  [312, 313, 5, 'ICMS'], [363, 313, 5, '0,00'], [312, 306, 5, 'IBS / CBS'], [363, 306, 5, '0,00'],
  [18, 283, 6, 'POTE FICTICIO DE CHOCOLATE 2L'], [18, 276, 6, '[NCM 21050010]'],
  [142, 282, 5, 'CST'], [164, 282, 5, '0102'], [142, 275, 5, 'CFOP'], [164, 275, 5, '5102'], [189, 283, 6, '6,0000'], [193, 277, 6, '[UN]'], [233, 283, 6, '23,5000'], [280, 283, 6, '141,00'],
  [312, 282, 5, 'ICMS'], [363, 282, 5, '0,00'],
  [18, 158, 6, 'DADOS ADICIONAIS'], [22, 150, 5, 'INFORMAÇÕES COMPLEMENTARES'],
];
// modelo "fábrica": 2 folhas, totais só na última ("*****" nas anteriores), sem fatura (à vista), protocolo com data
// dd-mm-aaaa, código no começo da descrição ("F-101 - ..."), "[NCM x] [cClassTrib y]" num só texto e valor do item
// impresso JÁ LÍQUIDO do desconto (soma dos itens = produtos − desconto)
const headFab = head.filter((t) => t[1] > 605).map((t) => (/^153260000999999/.test(t[3]) ? [t[0], t[1], t[2], '153260000999999 - 10-12-2026 10:15:00'] : t));
const totalsFab = (v) => [
  [18, 523, 6, 'TOTAL DOS PRODUTOS E TOTAL DA NOTA'],
  [18, 512, 5, 'VALOR TOTAL DOS PRODUTOS'], [18, 504, 6, v('286,50')], [131, 512, 5, 'VALOR DO FRETE'], [131, 504, 6, v('0,00')],
  [244, 512, 5, 'VALOR DO SEGURO'], [244, 504, 6, v('0,00')], [358, 512, 5, 'DESCONTO'], [358, 504, 6, v('28,65')], [471, 512, 5, 'OUTRAS DESPESAS ACESSÓRIAS'], [471, 504, 6, v('0,00')],
  [18, 493, 5, 'VALOR TOTAL DA NOTA'], [18, 485, 6, v('257,85')],
];
const itemsHeadFab = [
  [18, 343, 6, 'DADOS DOS PRODUTOS / SERVIÇOS'],
  [18, 332, 5, 'DESCRIÇÃO DO PRODUTO / SERVIÇO'], [151, 332, 5, 'CST /'], [151, 325, 5, 'CFOP'], [185, 332, 5, 'QTD / UN'], [227, 332, 5, 'VLR UNIT'], [270, 332, 5, 'VLR TOTAL'],
  [328, 332, 5, 'BASES DE'], [328, 325, 5, 'CÁLCULO'], [410, 332, 5, 'ALÍQUOTAS'], [496, 332, 5, 'VALOR DOS TRIBUTOS'],
];
const fabPage1 = [...headFab, ...totalsFab(() => '*****'), ...itemsHeadFab,
  [18, 314, 6, 'F-101 - PICOLE FICTICIO DE MORANGO'], [18, 308, 6, 'CAIXA COM 24 UNIDADES -'], [30, 301, 6, '[NCM 21050010] [cClassTrib 000001]'],
  [142, 313, 5, 'CST'], [164, 313, 5, '060'], [142, 306, 5, 'CFOP'], [164, 306, 5, '5405'], [189, 314, 6, '3,0000'], [193, 308, 6, '[CX]'], [233, 314, 6, '48,5000'], [280, 314, 6, '130,95'],
  [312, 313, 5, 'ICMS'], [363, 313, 5, '0,00'], [312, 306, 5, 'IBS / CBS'], [363, 306, 5, '0,00'],
  [18, 158, 6, 'DADOS ADICIONAIS'], [22, 150, 5, 'INFORMAÇÕES COMPLEMENTARES'], [22, 144, 5, 'Documento fictício gerado para testes automatizados.']];
const fabPage2 = [...headFab, ...totalsFab((x) => x), ...itemsHeadFab,
  [18, 314, 6, 'F-202 - POTE FICTICIO DE CHOCOLATE 2L'], [30, 307, 6, '[NCM 21050010] [cClassTrib 000001]'],
  [142, 313, 5, 'CST'], [164, 313, 5, '060'], [142, 306, 5, 'CFOP'], [164, 306, 5, '5405'], [189, 314, 6, '6,0000'], [193, 308, 6, '[UN]'], [233, 314, 6, '23,5000'], [280, 314, 6, '126,90'],
  [312, 313, 5, 'ICMS'], [363, 313, 5, '0,00'],
  [18, 158, 6, 'DADOS ADICIONAIS'], [22, 150, 5, 'INFORMAÇÕES COMPLEMENTARES']];
const pageDivs = (toks) => toks.map(([x, y, s, t]) => `<div style="left:${x}pt;top:${(841.89 - y - s * 0.8).toFixed(2)}pt;font-size:${s}pt">${t.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</div>`).join('');
const htmlPages = (pages) => `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:595.28pt 841.89pt;margin:0}body{margin:0;font-family:Arial,sans-serif}section{position:relative;width:595.28pt;height:841.89pt;overflow:hidden;page-break-after:always}section:last-child{page-break-after:auto}div{position:absolute;white-space:nowrap;line-height:1}</style></head><body>${
  pages.map((t) => `<section>${pageDivs(t)}</section>`).join('')}</body></html>`;
const html = (toks) => `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:595.28pt 841.89pt;margin:0}body{margin:0;font-family:Arial,sans-serif}div{position:absolute;white-space:nowrap;line-height:1}</style></head><body>${
  toks.map(([x, y, s, t]) => `<div style="left:${x}pt;top:${(841.89 - y - s * 0.8).toFixed(2)}pt;font-size:${s}pt">${t.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</div>`).join('')}</body></html>`;
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage();
  const classic = [...head, ...totalsClassic, ...itemsClassic];
  const variants = [
    ['classico', classic],
    ['ibs', [...head, ...totalsIbs, ...itemsIbs]],
    // homologação: deve ser recusado
    ['homologacao', [...classic, [133, 367, 30, 'SEM VALOR FISCAL']]],
    // total dos produtos diferente da soma dos itens: deve ser recusado (leitura insegura)
    ['divergente', classic.map((t) => (t[3] === '286,50' ? [t[0], t[1], t[2], '300,00'] : t))],
    ['fabrica', [fabPage1, fabPage2]],
  ];
  for (const [name, toks] of variants) {
    await p.setContent(name === 'fabrica' ? htmlPages(toks) : html(toks));
    await p.pdf({ path: path.join(__dirname, `danfe-ficticio-${name}.pdf`), format: 'A4', printBackground: false, preferCSSPageSize: true });
  }
  await b.close();
  console.log('chave', KEY);
})();
