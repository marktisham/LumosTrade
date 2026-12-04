import { AppDataAccess } from '../database/AppDataAccess';
import { DataAccess, BrokerManager } from 'lumostrade';

export async function getPlaceOrdersData() {
  try {
    // Mark the accounts whose broker Lumos can place orders with; the page offers only those
    const placingBrokerIds = new Set(BrokerManager.GetBrokerClients().filter(b => b.SupportsPlacingOrders()).map(b => b.GetBrokerID()));
    const accounts = (await DataAccess.GetAccounts()).map(a => ({ ...a, CanPlaceOrders: placingBrokerIds.has((a as any).BrokerID) }));
    return {
      title: 'Place Orders',
      accounts: accounts
    };
  } catch (error) {
    console.error('Error fetching place orders data:', error);
    return {
      title: 'Place Orders',
      accounts: []
    };
  }
}
