function expiryOptions(options, month) {
  const aliases = { D: 'DI', F: 'FE', O: 'OC', G: 'AG', A: 'AB', L: 'JL', DICIEMBRE: 'DI', DIC: 'DI' };
  const code = value => aliases[value] || value;
  return options.filter(o => code(o.symbol.match(/[A-Z]{1,2}$/)?.[0]) === code(month));
}

function alignExpiry(legs, options) {
  return legs.map(leg => {
    if (!leg.symbol || leg.type === 'ACC' || options.some(o => o.symbol === leg.symbol)) return leg;
    // Never roll an open position into another expiry.
    if (Number(leg.quantity)) return leg;
    const prefix = leg.symbol.replace(/[A-Z]{1,2}$/, '');
    const replacement = options.find(o => o.symbol.replace(/[A-Z]{1,2}$/, '') === prefix);
    return { ...leg, symbol: replacement?.symbol || '', premium: '', manualPrice: '' };
  });
}

function datedOptions(options, series, date) {
  return options.map(option => ({
    ...option, last: null, mark: null, bid: null, ask: null, impliedVolatility: null,
    ...series[option.symbol]?.[date]
  }));
}
