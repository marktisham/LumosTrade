export type MilestoneSortColumn = 'DayStart' | 'DayEnd' | 'Name' | 'AccountName';
export type SortDirection = 'asc' | 'desc';

const VALID_SORT_COLUMNS: readonly MilestoneSortColumn[] = ['DayStart', 'DayEnd', 'Name', 'AccountName'];

export class MilestoneFilter {
  sortColumn: MilestoneSortColumn;
  sortDirection: SortDirection;

  // Values come from the query string and end up in ORDER BY, so anything unexpected falls back to the default.
  constructor(
    sortColumn: string = 'DayStart',
    sortDirection: string = 'desc'
  ) {
    this.sortColumn = MilestoneFilter.isValidSortColumn(sortColumn) ? sortColumn : 'DayStart';
    this.sortDirection = sortDirection === 'asc' || sortDirection === 'desc' ? sortDirection : 'desc';
  }

  static isValidSortColumn(value: string): value is MilestoneSortColumn {
    return (VALID_SORT_COLUMNS as readonly string[]).includes(value);
  }

  getOrderByClause(alias: string = 'm'): string {
    let col = this.sortColumn as string;
    if (col === 'AccountName') {
      col = 'a.Name';
    } else {
      col = `${alias}.${col}`;
    }
    return `${col} ${this.sortDirection.toUpperCase()}`;
  }
}
