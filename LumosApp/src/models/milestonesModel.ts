import { AppDataAccess } from '../database/AppDataAccess';
import { DataAccess } from 'lumostrade';
import { GetMilestoneSettings } from '../utils/MilestoneSettings';

export async function getMilestonesData() {
  try {
    const milestones = await AppDataAccess.GetMilestones();
    const accounts = await DataAccess.GetAccounts();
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
