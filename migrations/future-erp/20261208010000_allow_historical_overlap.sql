alter table "erp_financials"."reporting_book_sources"
  add column "allow_historical_overlap" boolean not null default false,
  add constraint "reporting_book_sources_historical_overlap_role_check"
    check (not "allow_historical_overlap" or "source_role" = 'active');

create or replace function "erp_financials"."reject_overlapping_primary_book_source"()
returns trigger
language plpgsql
as $reporting_book_source_overlap$
begin
  perform pg_advisory_xact_lock(hashtextextended(
    'reporting-book-sources:' || new."tenant_id" || ':' || new."company_id" || ':' || new."book_id",
    0
  ));
  if new."source_role" <> 'adjustment' and exists (
    select 1
    from "erp_financials"."reporting_book_sources" existing
    where existing."tenant_id" = new."tenant_id"
      and existing."company_id" = new."company_id"
      and existing."book_id" = new."book_id"
      and existing."book_source_id" <> new."book_source_id"
      and existing."source_role" <> 'adjustment'
      and not (
        (new."source_role" = 'active' and new."allow_historical_overlap" and existing."source_role" = 'historical')
        or (existing."source_role" = 'active' and existing."allow_historical_overlap" and new."source_role" = 'historical')
      )
      and daterange(
        coalesce(existing."effective_from", '-infinity'::date),
        coalesce(existing."effective_through", 'infinity'::date),
        '[]'
      ) && daterange(
        coalesce(new."effective_from", '-infinity'::date),
        coalesce(new."effective_through", 'infinity'::date),
        '[]'
      )
  ) then
    raise exception 'historical and active reporting-book source windows cannot overlap; adjustment sources may overlap';
  end if;
  return new;
end
$reporting_book_source_overlap$;

drop trigger "reporting_book_sources_no_primary_overlap" on "erp_financials"."reporting_book_sources";

create trigger "reporting_book_sources_no_primary_overlap"
before insert or update of "tenant_id", "company_id", "book_id", "source_role", "effective_from", "effective_through", "allow_historical_overlap"
on "erp_financials"."reporting_book_sources"
for each row execute function "erp_financials"."reject_overlapping_primary_book_source"();
