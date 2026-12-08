'use client';

import React, { useEffect, useState } from 'react';
import { TrendingUp, TrendingDown } from 'lucide-react';
import { api } from '../lib/api';

export default function MarketTicker() {
  const [indices, setIndices] = useState([
    { symbol: 'NIFTY 50', value: 25921.2, change: 222.3, changePercent: 0.86, isPositive: true },
    { symbol: 'SENSEX', value: 84199.85, change: 402.91, changePercent: 0.48, isPositive: true },
    { symbol: 'BANK NIFTY', value: 64265.6, change: 146.85, changePercent: 0.23, isPositive: true },
    { symbol: 'NIFTY IT', value: 34443.95, change: 1520.05, changePercent: 4.62, isPositive: true },
    { symbol: 'S&P 500', value: 7201.85, change: -95.22, changePercent: -1.31, isPositive: false },
    { symbol: 'NASDAQ', value: 23726.21, change: -460.58, changePercent: -1.9, isPositive: false },
  ]);
  const [lastUpdated, setLastUpdated] = useState(null);

  useEffect(() => {
    async function loadIndices() {
      try {
        const res = await api.getIndices();
        if (res && res.indices) {
          setIndices(res.indices);
          setLastUpdated(new Date());
        }
      } catch (err) {
        // Fallback to default indices
      }
    }
    loadIndices();
    const interval = setInterval(loadIndices, 90000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="w-full bg-[#0b1120] border-b border-slate-800 text-xs py-2 px-4 overflow-x-auto select-none">
      <div className="flex items-center justify-between min-w-full gap-6">
        <div className="flex items-center space-x-6 min-w-max">
          <span className="flex items-center text-slate-400 font-semibold uppercase tracking-wider text-[10px]">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse mr-2"></span>
            Live Markets
          </span>
          {indices.map((idx) => {
            const isUp = (idx.change || 0) >= 0;
            return (
              <div key={idx.symbol} className="flex items-center space-x-2">
                <span className="text-slate-300 font-medium">{idx.symbol}</span>
                <span className="text-slate-100 font-semibold">
                  {idx.value ? idx.value.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '0.00'}
                </span>
                <span
                  className={`flex items-center font-medium ${
                    isUp ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {isUp ? <TrendingUp size={12} className="mr-0.5" /> : <TrendingDown size={12} className="mr-0.5" />}
                  {isUp ? '+' : ''}
                  {idx.changePercent ? idx.changePercent.toFixed(2) : '0.00'}%
                </span>
              </div>
            );
          })}
        </div>
        {lastUpdated && (
          <span className="text-[11px] text-slate-500 font-medium whitespace-nowrap pl-4">
            Updated {lastUpdated.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })}
          </span>
        )}
      </div>
    </div>
  );
}
