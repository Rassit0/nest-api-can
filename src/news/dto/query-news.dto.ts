import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, IsOptional } from 'class-validator';
import { i18nValidationMessage } from 'nestjs-i18n';
import { OrderBy } from '../../common/dto/pagination';

export const NEWS_SORTABLE_FIELDS = [
  'title',
  'category',
  'status',
  'publishedAt',
  'createdAt',
  'updatedAt',
  'id',
] as const;

export type NewsSortField = (typeof NEWS_SORTABLE_FIELDS)[number];

export class QueryNewsDto {
  @ApiPropertyOptional({
    description: 'Campo por el cual ordenar las noticias',
    enum: NEWS_SORTABLE_FIELDS,
    example: 'createdAt',
  })
  @IsOptional()
  @IsIn(NEWS_SORTABLE_FIELDS, {
    message: i18nValidationMessage('validation.IS_IN', {
      validValues: NEWS_SORTABLE_FIELDS.join(', '),
    }),
  })
  sortField?: NewsSortField;

  @ApiPropertyOptional({
    description: 'Dirección de ordenamiento',
    enum: OrderBy,
    example: OrderBy.DESC,
  })
  @IsOptional()
  @IsEnum(OrderBy)
  orderBy?: OrderBy;
}
