import { AppDataAccess } from '../database/AppDataAccess';
import { DataAccess } from 'lumostrade';
import { GetMilestoneSettings } from '../utils/MilestoneSettings';

export async function getMilestonesData() {
  try {
    const milestones = await AppDataAccess.GetMilestones();
    const accounts: any[] = await DataAccess.GetAccounts();
    // GetAccounts skips closed accounts. Add any closed account a milestone still points at,
    // so the page can show its name and editing the milestone keeps it.
    const openIds = new Set(accounts.map(a => a.AccountID));
    const missingIds = Array.from(new Set(
      milestones.map(m => m.AccountID).filter((id): id is number => id != null && !openIds.has(id))
    ));
    for (const id of missingIds) {
      const closed = await DataAccess.GetAccount(id);
      if (closed) {
        accounts.push({ ...closed, Name: `${closed.Name} (closed)`, Closed: true });
      }
    }
    const settings = await GetMilestoneSettings();
    return {
      title: 'Milestones',
      milestones: milestones,
      accounts: accounts,
      showOnCharts: settings.showOnCharts
    };
  } catch (error) {
    console.error('Error fetching milestones:', error);
    return {
      title: 'Milestones',
      milestones: [],
      accounts: [],
      showOnCharts: true
    };
  }
}
