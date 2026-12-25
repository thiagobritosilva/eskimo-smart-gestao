import ExcelJS from 'exceljs';
import { listProducts } from './products.service.js';

type Filters = Parameters<typeof listProducts>[0];
interface Row { internal_code: string; barcode: string | null; name: string; category_name: string | null; unit_code: string; stock_qty: string; sale_price: string | null; avg_cost: string | null; cost_price: string | null; margin_percent: string | null }

/**
 * Planilha de inventário (contagem física): mesmas colunas da tela Produtos e saldos (produto, estoque, preço, custo médio, margem)
 * + coluna "Contagem" em branco e "Diferença" calculada pela própria planilha. Custos só para quem pode vê-los.
 */
export async function inventorySheetXlsx(f: Filters, withCost: boolean, generatedBy: string): Promise<Buffer> {
  const rows = (await listProducts(f)) as Row[];
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Eskimo Smart Gestão';
  const ws = wb.addWorksheet('Inventário', {
    pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '5:5', margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 } },
    headerFooter: { oddFooter: '&LInventário de estoque&RPágina &P de &N' },
  });
  const when = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const filtro = [f.status === 'inativos' ? 'produtos inativos' : f.status === 'todos' ? 'todos os produtos' : 'produtos ativos', f.search ? `busca "${f.search}"` : ''].filter(Boolean).join(' · ');
  ws.addRow(['Inventário de estoque — contagem física']).font = { bold: true, size: 14 };
  ws.addRow([`Gerado em ${when} por ${generatedBy} · ${filtro} · ${rows.length} itens. "Estoque" = saldo do sistema na hora da geração (todos os locais).`]);
  ws.addRow(['Preencha a coluna CONTAGEM com o que foi contado; a DIFERENÇA é calculada (contagem − sistema). Lance as correções em Estoque › Corrigir (com motivo).']);
  ws.addRow([]);
  const cols = ['Código', 'Cód. barras', 'Produto', 'Categoria', 'Un.', 'Estoque (sistema)', 'CONTAGEM', 'Diferença', 'Preço',
    ...(withCost ? ['Custo médio', 'Margem', 'Valor em estoque (custo)', 'Diferença em R$ (custo)'] : []), 'Observação'];
  const head = ws.addRow(cols);
  head.font = { bold: true };
  head.alignment = { vertical: 'middle', wrapText: true };
  head.height = 30;
  head.eachCell((c, i) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cols[i - 1] === 'CONTAGEM' ? 'FFFDE68A' : 'FFE2E8F0' } }; });
  const money = '"R$" #,##0.00';
  const qty = '#,##0.###';
  const first = ws.rowCount + 1;
  for (const p of rows) {
    const cost = p.avg_cost ?? p.cost_price;
    const r = ws.addRow([p.internal_code, p.barcode ?? '', p.name, p.category_name ?? '', p.unit_code, Number(p.stock_qty), null, null,
      p.sale_price != null ? Number(p.sale_price) : null,
      ...(withCost ? [cost != null ? Number(cost) : null, p.margin_percent != null ? Number(p.margin_percent) / 100 : null, null, null] : []), '']);
    const n = r.number;
    r.getCell(8).value = { formula: `IF(G${n}="","",G${n}-F${n})` };
    r.getCell(6).numFmt = qty; r.getCell(7).numFmt = qty; r.getCell(8).numFmt = `+${qty};-${qty};0`;
    r.getCell(9).numFmt = money;
    r.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
    r.getCell(7).border = { left: { style: 'thin' }, right: { style: 'thin' }, bottom: { style: 'hair' } };
    if (Number(p.stock_qty) < 0) r.getCell(6).font = { color: { argb: 'FFDC2626' }, bold: true };
    if (withCost) {
      r.getCell(10).numFmt = money; r.getCell(11).numFmt = '0.0%';
      r.getCell(12).value = { formula: `IF(J${n}="","",MAX(F${n},0)*J${n})` }; r.getCell(12).numFmt = money;
      r.getCell(13).value = { formula: `IF(OR(G${n}="",J${n}=""),"",H${n}*J${n})` }; r.getCell(13).numFmt = money;
    }
  }
  const last = ws.rowCount;
  if (rows.length) {
    const t = ws.addRow(['', '', 'TOTAIS', '', '', null, null, null, null, ...(withCost ? [null, null, null, null] : []), '']);
    t.font = { bold: true };
    t.getCell(6).value = { formula: `SUM(F${first}:F${last})` }; t.getCell(6).numFmt = qty;
    t.getCell(7).value = { formula: `SUM(G${first}:G${last})` }; t.getCell(7).numFmt = qty;
    t.getCell(8).value = { formula: `SUM(H${first}:H${last})` }; t.getCell(8).numFmt = `+${qty};-${qty};0`;
    if (withCost) {
      t.getCell(12).value = { formula: `SUM(L${first}:L${last})` }; t.getCell(12).numFmt = money;
      t.getCell(13).value = { formula: `SUM(M${first}:M${last})` }; t.getCell(13).numFmt = money;
    }
    t.eachCell((c) => { c.border = { top: { style: 'thin' } }; });
  }
  ws.addRow([]);
  ws.addRow(['Contado por: ______________________________   Conferido por: ______________________________   Data: ____/____/______']);
  const widths = [15, 15, 42, 16, 6, 11, 12, 11, 11, ...(withCost ? [12, 9, 15, 15] : []), 26];
  ws.columns.forEach((c, i) => { c.width = widths[i] ?? 12; });
  ws.views = [{ state: 'frozen', ySplit: 5, xSplit: 3 }];
  if (rows.length) ws.autoFilter = { from: { row: 5, column: 1 }, to: { row: last, column: cols.length } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}
