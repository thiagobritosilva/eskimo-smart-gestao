import { describe, expect, it } from 'vitest';
import { packFromDescription } from '../src/modules/purchases/nfe.import.js';

describe('unidades por embalagem lidas da descrição do item da NF-e', () => {
  it('lê o "NX" de fardos e caixas', () => {
    const f = (description: string, unit = 'CX') => packFromDescription({ unit, description });
    expect(f('COCA COLA LMPM LT 12X310ML')).toBe(12);
    expect(f('COCA COLA ZERO PET 9X2L')).toBe(9);
    expect(f('CRYSTAL MBJ CG PT 15X500 RV')).toBe(15);
    expect(f('MONS MANGO LOCO LT 6X473ML RV')).toBe(6);
    expect(f('SPRITE ORIGINAL LT 6X310ML')).toBe(6);
    expect(f('PICOLE FRUTA 1X1', 'CX')).toBeNull(); // 1 não é embalagem
    expect(f('COCA COLA LT 12X310ML', 'UN')).toBeNull(); // nota já em unidade
    expect(f('SORVETE POTE 2L')).toBeNull(); // sem "NX"
  });
});
