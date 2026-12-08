import { db } from '../data/db.js';
import { marketService } from './marketService.js';

export const watchlistService = {
  // Get user watchlist with live enriched asset data
  async getWatchlist(userId = 'demo-user-1') {
    let user = await db.findUserById(userId);
    if (!user) user = await db.findUserByEmail('demo@investiq.com');
    const uId = user ? user.id : userId;

    const userWatchlist = await db.getUserWatchlist(uId);
    const symbols = userWatchlist.symbols || [];

    const catalogBySymbol = new Map(
      symbols.map((symbol) => {
        const catalog = db.data.assets.find(
          (a) => a.symbol.toUpperCase() === String(symbol).toUpperCase()
        );
        return [String(symbol).toUpperCase(), catalog || null];
      })
    );

    // Batch the live quote request so the watchlist shows real market prices.
    const liveMap = await marketService.fetchLiveQuotes(
      symbols
        .filter((symbol) => {
          const catalog = catalogBySymbol.get(String(symbol).toUpperCase());
          return !catalog || catalog.type === 'STOCK';
        })
        .map((symbol) => {
          const catalog = catalogBySymbol.get(String(symbol).toUpperCase());
          return {
            symbol: catalog?.symbol || symbol,
            ticker: catalog?.ticker,
            key: String(symbol).toUpperCase(),
          };
        })
    );

    const items = await Promise.all(
      symbols.map(async (symbol) => {
        const key = String(symbol).toUpperCase();
        const catalog = catalogBySymbol.get(key);
        const live = liveMap.get(key);

        if (catalog) return marketService.mergeLiveQuote(catalog, live);
        if (live) return marketService._buildDynamicAsset(live, key);
        return (await marketService.getAssetBySymbol(key)) || null;
      })
    );

    const validItems = items.filter(Boolean);

    return {
      id: userWatchlist.id,
      name: userWatchlist.name,
      count: validItems.length,
      items: validItems,
    };
  },

  // Toggle asset in watchlist (Add or Remove)
  async toggleWatchlist(userId = 'demo-user-1', symbol) {
    if (!symbol) throw new Error('Symbol is required');
    const sym = symbol.toUpperCase().trim();

    let user = await db.findUserById(userId);
    if (!user) user = await db.findUserByEmail('demo@investiq.com');
    const uId = user ? user.id : userId;

    const userWatchlist = await db.getUserWatchlist(uId);
    const index = (userWatchlist.symbols || []).indexOf(sym);
    let isAdded = false;

    if (index > -1) {
      userWatchlist.symbols.splice(index, 1);
      isAdded = false;
    } else {
      if (!userWatchlist.symbols) userWatchlist.symbols = [];
      userWatchlist.symbols.push(sym);
      isAdded = true;
    }

    await db.saveWatchlist(userWatchlist);

    const updated = await this.getWatchlist(uId);

    return {
      success: true,
      symbol: sym,
      isBookmarked: isAdded,
      message: isAdded ? `Added ${sym} to your watchlist` : `Removed ${sym} from your watchlist`,
      watchlist: updated,
    };
  },
};
