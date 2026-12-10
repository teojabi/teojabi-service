"""Read-only local preview bridge. Never imports or runs the user's ETL scripts."""
import ast
import json
import os
import re
import sys
from datetime import date, datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import psycopg2
from psycopg2.extensions import parse_dsn
from psycopg2.extras import RealDictCursor


def _local_dsn():
    source = Path('C:/opencode/database/build_master_land.py')
    tree = ast.parse(source.read_text(encoding='utf-8-sig'))
    return next(ast.literal_eval(n.value) for n in tree.body
                if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == 'DB' for t in n.targets))


def _data_dsn():
    mode = (os.getenv('TEOJABI_DATA_SOURCE') or 'local').strip().lower()
    if os.getenv('TEOJABI_SERVICE_MODE') == 'production' and mode != 'supabase':
        raise ValueError('Production requires Supabase')
    if mode in ('supabase', 'remote'):
        dsn = os.getenv('TEOJABI_DATABASE_URL') or os.getenv('DATABASE_URL')
        if not dsn:
            raise ValueError('Remote database URL required')
        # Prisma accepts client-only URL options that libpq/psycopg2 rejects.
        # Remove only those options and preserve the database endpoint and SSL options.
        parts = urlsplit(dsn)
        query = [(key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True)
                 if key not in ('pgbouncer', 'connection_limit')]
        dsn = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))
        return dsn, 'supabase'
    return _local_dsn(), 'local'


def connect():
    dsn, mode = _data_dsn()
    config = parse_dsn(dsn)
    host = config.get('host') or ''
    port = config.get('port')
    if mode == 'local':
        if host not in ('localhost', '127.0.0.1') or port != '5433':
            raise ValueError('Local database required')
    else:
        if not (host.endswith('.supabase.co') or 'pooler.supabase.com' in host):
            raise ValueError('Supabase database required')
        if port not in ('5432', '6543'):
            raise ValueError('Unexpected Supabase port')
        config.setdefault('sslmode', 'require')
    return psycopg2.connect(**config, connect_timeout=10, application_name='teojabi_beta_preview',
                           options='-c default_transaction_read_only=on -c statement_timeout=20000')


CADENCE_DAYS = {'daily': 3, 'weekly': 10, 'monthly': 45, 'quarterly': 120, 'yearly': 400}
# 공공데이터 월별 갱신 상태 점검 대상. 테이블/컬럼이 없으면 unknown으로 남긴다.
STATUS_TABLES = [
    {'id': 'building_info', 'label': '건축물대장 표제부', 'cadence': 'monthly',
     'table': 'public.building_info', 'ts': ['updated_at', 'created_at'],
     'note': '서울시 건축물대장 표제부 · 매월 갱신'},
    {'id': 'seoul_building_register', 'label': '건축물대장 원장', 'cadence': 'monthly',
     'table': 'public.seoul_building_register', 'ts': ['updated_at', 'created_at', 'base_date'],
     'note': '표제부·총괄표제부 원장 원자료 · 매월 갱신'},
    {'id': 'land_use_info', 'label': '토지이용계획', 'cadence': 'monthly',
     'table': 'public.land_use_info', 'ts': ['updated_at', 'created_at'],
     'note': '용도지역·지구·구역 · 매월 갱신'},
    {'id': 'land_ledger', 'label': '토지대장', 'cadence': 'monthly',
     'table': 'public.master_land', 'ts': ['ledger_snapshot_date', 'ledger_data_date'],
     'note': '서울 토지·임야대장 · 월별 갱신(수동 원본 반영)'},
    {'id': 'zoning', 'label': '도시계획(용도지역)', 'cadence': 'monthly',
     'table': 'public.master_land', 'ts': ['zoning_updated_at'],
     'note': 'UPIS 용도지역·경관지구·고도지구 · 매월 갱신'},
    {'id': 'surrounding_projects', 'label': '도시계획 사업', 'cadence': 'monthly',
     'table': 'public.surrounding_projects', 'ts': ['updated_at', 'created_at'],
     'note': '도시개발·공공사업·도시철도 · 매월 갱신'},
    {'id': 'commercial_districts', 'label': '상권정보', 'cadence': 'quarterly',
     'table': 'public.commercial_districts', 'ts': ['updated_at', 'created_at'],
     'note': '서울 상권분석서비스(영역·유동인구·매출) · 분기 갱신'},
    {'id': 'official_land_price', 'label': '개별공시지가', 'cadence': 'yearly',
     'table': 'public.official_land_price', 'year': 'ref_year',
     'note': '매년 1월 1일 기준 · 연 1회 갱신'},
]


def _as_datetime(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day, tzinfo=timezone.utc)
    text = str(value).strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace('Z', '+00:00'))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        pass
    digits = re.sub(r'\D', '', text)
    try:
        if len(digits) >= 8:
            return datetime(int(digits[:4]), int(digits[4:6]), int(digits[6:8]), tzinfo=timezone.utc)
        if len(digits) >= 6:
            return datetime(int(digits[:4]), int(digits[4:6]), 1, tzinfo=timezone.utc)
    except ValueError:
        pass
    return None


def _table_oid(cur, table):
    cur.execute('SELECT to_regclass(%s) AS oid', (table,))
    row = cur.fetchone()
    return row.get('oid') if row else None


def _table_columns(cur, table):
    schema, _, name = table.partition('.')
    cur.execute('''SELECT column_name FROM information_schema.columns
                   WHERE table_schema=%s AND table_name=%s''',
                (schema or 'public', name))
    return {row['column_name'] for row in cur.fetchall()}


def _safe_scalar(cur, sql, params=()):
    cur.execute('SAVEPOINT pd_status')
    try:
        cur.execute(sql, params)
        row = cur.fetchone()
        value = next(iter(row.values()), None) if row else None
        cur.execute('RELEASE SAVEPOINT pd_status')
        return value
    except Exception:
        cur.execute('ROLLBACK TO SAVEPOINT pd_status')
        return None


def _table_status(cur, spec):
    table = spec['table']
    item = {'id': spec['id'], 'label': spec['label'], 'cadence': spec['cadence'],
            'table': table, 'note': spec.get('note', '')}
    oid = _table_oid(cur, table)
    if oid is None:
        item.update(rowCount=None, countMode=None, latestAt=None, ageDays=None,
                    status='missing', message='테이블을 찾을 수 없습니다.')
        return item
    estimate = _safe_scalar(cur, 'SELECT reltuples::bigint AS n FROM pg_class WHERE oid=to_regclass(%s)', (table,))
    count, mode = None, None
    # 큰 표의 count(*)는 관리자 화면을 오래 기다리게 하므로 통계 추정치를 우선 쓴다.
    if estimate is not None and estimate > 0:
        count, mode = int(estimate), 'estimate'
    else:
        count = _safe_scalar(cur, f'SELECT count(*) AS n FROM {table}')
        mode = 'exact' if count is not None else None
        if count is None and estimate is not None:
            count, mode = int(estimate), 'estimate'
    latest = None
    if spec.get('year'):
        columns = _table_columns(cur, table)
        if spec['year'] in columns:
            year = _safe_scalar(cur, f'SELECT max("{spec["year"]}") AS y FROM {table}')
            if year:
                try:
                    latest = datetime(int(year), 1, 1, tzinfo=timezone.utc)
                except (TypeError, ValueError):
                    latest = None
    else:
        columns = _table_columns(cur, table)
        for column in spec.get('ts', []):
            if column not in columns:
                continue
            value = _safe_scalar(cur, f'SELECT max("{column}") AS at FROM {table}')
            parsed = _as_datetime(value)
            if parsed and (latest is None or parsed > latest):
                latest = parsed
            if latest:
                break
    _apply_status(item, latest, count)
    item.update(rowCount=count, countMode=mode)
    return item


def _apply_status(item, latest, count):
    now = datetime.now(timezone.utc)
    if count == 0:
        item.update(status='empty', message='데이터가 없습니다.')
        return
    if latest is None:
        item.update(status='unknown', message='갱신 기준일을 확인할 수 없습니다.')
        return
    age = (now - latest.astimezone(timezone.utc)).total_seconds() / 86400
    limit = CADENCE_DAYS.get(item['cadence'])
    item.update(ageDays=round(age, 1), latestAt=latest.astimezone(timezone.utc).isoformat())
    if limit is None:
        item.update(status='unknown', message='갱신 주기를 확인할 수 없습니다.')
    elif age <= limit:
        item.update(status='ok', message='정상 갱신 범위 안에 있습니다.')
    else:
        item.update(status='stale', message=f'{int(age)}일째 갱신이 확인되지 않습니다.')


def read_public_data_status(connection):
    """공공데이터별 보유 건수와 마지막 갱신일을 점검한다."""
    now = datetime.now(timezone.utc)
    items = []
    with connection.cursor(cursor_factory=RealDictCursor) as cur:
        snapshots = {}
        try:
            cur.execute("SELECT name,data,updated_at FROM public.snapshots WHERE name IN ('inventory-summary','disco-activity','monthly-automation')")
            for row in cur.fetchall():
                snapshots[row['name']] = {'data': row.get('data') or {}, 'updatedAt': _as_datetime(row.get('updated_at'))}
        except Exception:
            connection.rollback()

        inventory = snapshots.get('inventory-summary', {}).get('data') or {}
        disco = snapshots.get('disco-activity', {}).get('data') or {}
        runs = disco.get('runs') if isinstance(disco.get('runs'), list) else []
        disco_at = _as_datetime(runs[0].get('completedAt')) if runs and isinstance(runs[0], dict) else None

        for spec in STATUS_TABLES:
            try:
                item = _table_status(cur, spec)
            except Exception:
                connection.rollback()
                item = {'id': spec['id'], 'label': spec['label'], 'cadence': spec['cadence'],
                        'table': spec['table'], 'note': spec.get('note', ''),
                        'rowCount': None, 'countMode': None, 'latestAt': None,
                        'ageDays': None, 'status': 'unknown',
                        'message': '점검 중 오류가 발생했습니다.'}
            items.append(item)

        # 건축물대장은 스냅샷 기준일이 있으면 함께 비교해 실제 반영일을 보여준다.
        building = next((item for item in items if item['id'] == 'building_info'), None)
        register_item = next((item for item in items if item['id'] == 'seoul_building_register'), None)
        snapshot_at = _as_datetime(inventory.get('buildingsUpdatedAt'))
        if register_item is not None:
            register_latest = max([value for value in (_as_datetime(register_item.get('latestAt')), snapshot_at) if value], default=None)
            _apply_status(register_item, register_latest, register_item.get('rowCount'))
            if snapshot_at:
                register_item['snapshotAt'] = snapshot_at.astimezone(timezone.utc).isoformat()
        if building is not None:
            snapshot_count = inventory.get('buildings')
            if isinstance(snapshot_count, (int, float)) and snapshot_count > 0:
                building['rowCount'] = int(snapshot_count)
                building['countMode'] = 'snapshot'
            latest_value = _as_datetime(building.get('latestAt'))
            register_at = _as_datetime(register_item.get('latestAt')) if register_item else None
            latest = max([value for value in (latest_value, snapshot_at, register_at) if value], default=None)
            _apply_status(building, latest, building.get('rowCount'))
            if snapshot_at:
                building['snapshotAt'] = snapshot_at.astimezone(timezone.utc).isoformat()

        # 실거래(디스코 일일 수집)와 경매·공매 수집 현황.
        transaction_count = inventory.get('transactions')
        transaction = {'id': 'transactions', 'label': '실거래', 'cadence': 'daily',
                       'table': 'snapshots:inventory-summary', 'note': '디스코 실거래 일일 수집',
                       'rowCount': int(transaction_count) if isinstance(transaction_count, (int, float)) else None,
                       'countMode': 'snapshot' if isinstance(transaction_count, (int, float)) else None}
        _apply_status(transaction, disco_at, transaction.get('rowCount'))
        items.append(transaction)

        for table, label in (('public.auction_item', '경매'), ('public.onbid_item', '공매')):
            oid = _table_oid(cur, table)
            item = {'id': table.split('.')[-1], 'label': label, 'cadence': 'daily',
                    'table': table, 'note': '일일 수집'}
            if oid is None:
                item.update(rowCount=None, countMode=None, latestAt=None, ageDays=None,
                            status='missing', message='테이블을 찾을 수 없습니다.')
            else:
                estimate = _safe_scalar(cur, 'SELECT reltuples::bigint AS n FROM pg_class WHERE oid=to_regclass(%s)', (table,))
                count = _safe_scalar(cur, f'SELECT count(*) AS n FROM {table}')
                item['rowCount'] = count if count is not None else (int(estimate) if estimate else None)
                item['countMode'] = 'exact' if count is not None else ('estimate' if estimate else None)
                latest = _as_datetime(_safe_scalar(cur, f'SELECT max(crawled_at) AS at FROM {table}'))
                _apply_status(item, latest, item['rowCount'])
            items.append(item)

    counts = {'ok': 0, 'stale': 0, 'unknown': 0, 'missing': 0, 'empty': 0}
    for item in items:
        counts[item.get('status', 'unknown')] = counts.get(item.get('status', 'unknown'), 0) + 1
    automation = snapshots.get('monthly-automation')
    return {'status': 'ready', 'generatedAt': now.isoformat(),
            'summary': {'total': len(items), **counts}, 'items': items,
            'automation': automation.get('data') if automation else None,
            'automationUpdatedAt': (automation.get('updatedAt').isoformat() if automation and automation.get('updatedAt') else None)}


def read(operation, value=None):
    if operation not in ('catalog', 'parcel', 'risk', 'context', 'registers', 'site-parcels', 'parcel-context', 'parcel-documents', 'land-record', 'nearby-transactions', 'selected-risk', 'selected-context', 'selected-registers', 'selected-land-record', 'naver-listing', 'disco-listing', 'commercial', 'commercial-areas', 'surrounding', 'redevelop-map', 'redevelop-nearby', 'redevelop-included', 'land-use', 'nearest-parcel', 'neighborhoods', 'station', 'public-data-status'):
        raise ValueError('Unsupported operation')
    if operation == 'parcel' and not re.fullmatch(r'\d{19}', value or ''):
        raise ValueError('Invalid parcel')
    connection = connect()
    try:
        if operation == 'public-data-status':
            return read_public_data_status(connection)
        if operation == 'station':
            token = re.sub(r'\s+', '', value or '')
            if not token or len(token) > 20:
                raise ValueError('Invalid station')
            with connection.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute('''SELECT station_name, lat, lng FROM public.seoul_subway_stations
                                  WHERE replace(station_name,' ','') LIKE %s AND lat IS NOT NULL
                                  ORDER BY length(station_name) LIMIT 1''', ('%' + token + '%',))
                row = cursor.fetchone()
            if not row:
                return {'status': 'missing'}
            return {'status': 'ready', 'station': {'name': row['station_name'], 'lat': float(row['lat']), 'lng': float(row['lng'])}}
        if operation == 'naver-listing':
            if not re.fullmatch(r'\d{1,30}', value or ''):
                raise ValueError('Invalid listing number')
            with connection.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute('''SELECT "매물번호" AS "sourceId", "대지위치" AS address, "구" AS district, "동" AS neighborhood,
                                         pnu, lat, lng, "거래가격" AS price, "대지면적" AS landArea, "연면적" AS floorArea,
                                         "층정보" AS floorInfo, "주용도코드명" AS mainUse, "매물특징" AS description,
                                         "용도지역" AS zoning, "도로폭_m" AS roadWidth, "사용승인일자" AS approvalDate
                                  FROM public.naver WHERE "매물번호"=%s LIMIT 1''', (value,))
                row = cursor.fetchone()
            if not row:
                return {'status': 'missing'}
            # RealDictCursor lowercases unquoted aliases like landArea; read positionally to stay exact.
            keys = ['sourceId', 'address', 'district', 'neighborhood', 'pnu', 'lat', 'lng', 'price',
                    'landArea', 'floorArea', 'floorInfo', 'mainUse', 'description', 'zoning', 'roadWidth', 'approvalDate']
            data = dict(zip(keys, list(row.values())))
            price = data['price']
            zoning_text = str(data['zoning'] or '').strip()
            broad = None
            for label, key in (('주거지역', '주거'), ('상업지역', '상업'), ('공업지역', '공업'), ('녹지지역', '녹지')):
                if key in zoning_text:
                    broad = label; break
            return {'status': 'ready', 'sourceId': str(data['sourceId']), 'address': data['address'] or '',
                    'district': data['district'] or '', 'neighborhood': data['neighborhood'] or '',
                    'pnu': data['pnu'] if data['pnu'] and re.fullmatch(r'\d{19}', str(data['pnu'])) else None,
                    'position': {'lat': float(data['lat']), 'lng': float(data['lng'])} if data['lat'] and data['lng'] else None,
                    'priceWon': int(round(float(price) * 100000000)) if price is not None else None,
                    'areaM2': float(data['landArea']) if data['landArea'] else None,
                    'floorAreaM2': float(data['floorArea']) if data['floorArea'] else None,
                    'floorInfo': data['floorInfo'] or '', 'description': data['description'] or '',
                    'approvalDate': data['approvalDate'] or '', 'roadWidthM': float(data['roadWidth']) if data['roadWidth'] else None,
                    'zoning': {'status': 'matched', 'groups': [broad] if broad else [], 'entries': [{'name': zoning_text}]} if zoning_text else {'status': 'missing', 'groups': [], 'entries': []},
                    'kind': 'land' if data['mainUse'] == '토지' else 'building'}
        if operation == 'disco-listing':
            if not re.fullmatch(r'[A-Za-z0-9]{4,24}', value or ''):
                raise ValueError('Invalid disco listing')
            with connection.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute('''SELECT did::text AS "sourceId", address, gu, dong, pnu, lat, lng,
                                         price_manwon, land_area_m2, floor_area_m2, ts, use_zone, road_width_m
                                  FROM public.disco_listing WHERE did::text=%s AND active LIMIT 1''', (value,))
                row = cursor.fetchone()
            if not row:
                return {'status': 'missing'}
            data = dict(row)
            zoning_text = str(data['use_zone'] or '').strip()
            broad = None
            for label, key in (('주거지역', '주거'), ('상업지역', '상업'), ('공업지역', '공업'), ('녹지지역', '녹지')):
                if key in zoning_text:
                    broad = label; break
            price = data['price_manwon']
            return {'status': 'ready', 'sourceId': str(data['sourceId']), 'address': data['address'] or '',
                    'district': data['gu'] or '', 'neighborhood': data['dong'] or '',
                    'pnu': data['pnu'] if data['pnu'] and re.fullmatch(r'\d{19}', str(data['pnu'])) else None,
                    'position': {'lat': float(data['lat']), 'lng': float(data['lng'])} if data['lat'] is not None and data['lng'] is not None else None,
                    'priceWon': int(round(float(price) * 10000)) if price is not None else None,
                    'areaM2': float(data['land_area_m2']) if data['land_area_m2'] else None,
                    'floorAreaM2': float(data['floor_area_m2']) if data['floor_area_m2'] else None,
                    'kind': 'land' if str(data['ts']) == '1' else 'building',
                    'roadWidthM': float(data['road_width_m']) if data['road_width_m'] else None,
                    'zoning': {'status': 'matched', 'groups': [broad] if broad else [], 'entries': [{'name': zoning_text}]} if zoning_text else {'status': 'missing', 'groups': [], 'entries': []}}
        if operation == 'neighborhoods':
            with connection.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute('''SELECT "구" AS gu, "동" AS dong FROM public.naver
                                  WHERE "구" IS NOT NULL AND "동" IS NOT NULL
                                  UNION
                                  SELECT gu, dong FROM public.disco_listing
                                  WHERE active AND gu IS NOT NULL AND dong IS NOT NULL''')
                rows = cursor.fetchall()
            districts = {}
            for row in rows:
                gu = str(row['gu'] or '').strip().split()[-1] if str(row['gu'] or '').strip() else ''
                dong = str(row['dong'] or '').strip()
                if not gu or not dong:
                    continue
                districts.setdefault(gu, set()).add(dong)
            return {'status': 'ready', 'districts': {gu: sorted(v) for gu, v in districts.items()}}
        if operation.startswith('selected-'):
            reference=json.loads(value)
            if not isinstance(reference,dict) or not re.fullmatch(r'(?:\d{1,30}|[a-f0-9-]{36}|[A-Za-z0-9]{4,24})',reference.get('sourceId','')):
                raise ValueError('Invalid selected listing')
            if reference.get('pnu') is not None and not re.fullmatch(r'11\d{17}',reference['pnu']):
                raise ValueError('Invalid parcel')
            if not isinstance(reference.get('address'),str) or len(reference['address'])>300:
                raise ValueError('Invalid address')
            if operation=='selected-land-record':
                from land_reader import read_land_record
                return read_land_record(connection,reference['sourceId'],reference=reference)
            from risk_reader import read_risk
            return read_risk(connection,reference['sourceId'],include_registers=operation!='selected-context',include_context=operation!='selected-registers',reference=reference)
        if operation == 'nearby-transactions':
            from transaction_reader import read_transactions
            return read_transactions(connection, json.loads(value))
        if operation == 'parcel-context':
            from risk_reader import read_risk
            return read_risk(connection, value, include_registers=False, parcel_pnu=value)
        if operation == 'parcel-documents':
            if not re.fullmatch(r'11\d{17}', value or ''):
                raise ValueError('Invalid parcel')
            from risk_reader import read_risk
            from land_reader import read_land_record
            risk = read_risk(connection, value, include_context=False, parcel_pnu=value)
            return {'status': 'ready', 'pnu': value, 'address': risk.get('address'),
                    'registers': risk,
                    'land': read_land_record(connection, value, reference={'pnu': value, 'address': risk.get('address') or ''})}
        if operation == 'land-record':
            from land_reader import read_land_record
            return read_land_record(connection, value)
        if operation in ('risk', 'context', 'registers'):
            from risk_reader import read_risk
            return read_risk(connection, value, include_registers=operation != 'context', include_context=operation != 'registers')
        if operation == 'site-parcels':
            from site_reader import read_site_parcels
            return read_site_parcels(connection, json.loads(value))
        if operation in ('commercial', 'commercial-areas'):
            from commercial_reader import read_commercial, read_commercial_areas
            if operation == 'commercial':
                return read_commercial(connection, value or '{}')
            return read_commercial_areas(connection, value or '{}')
        if operation == 'surrounding':
            from surrounding_reader import read_surrounding
            return read_surrounding(connection, value or '{}')
        if operation == 'redevelop-map':
            from redevelop_reader import read_redevelop_map
            return read_redevelop_map(connection, json.loads(value or '{}'))
        if operation == 'redevelop-nearby':
            params = json.loads(value or '{}')
            lat, lng = params.get('lat'), params.get('lng')
            radius = params.get('radius') or 500
            if lat is None or lng is None:
                return {'status': 'missing', 'rows': []}
            with connection.cursor() as cur:
                cur.execute('SELECT public.teojabi_redevelop_nearby(%s::jsonb) AS r',
                            (json.dumps({'lat': lat, 'lng': lng, 'radius': radius}),))
                payload = cur.fetchone()[0]
            return payload or {'status': 'ready', 'rows': []}
        if operation == 'redevelop-included':
            if not re.fullmatch(r'11\d{17}', value or ''):
                raise ValueError('Invalid parcel')
            from redevelop_reader import read_redevelop_included
            return read_redevelop_included(connection, value)
        if operation == 'land-use':
            if not re.fullmatch(r'\d{19}', value or ''):
                raise ValueError('Invalid parcel')
            with connection.cursor(cursor_factory=RealDictCursor) as cur:
                cur.execute('''SELECT zone_cls_cd, zone_cls_nm, note FROM public.land_use_info
                               WHERE pnu=%s ORDER BY zone_cls_nm''', (value,))
                rows = cur.fetchall()
            return {'status': 'ready', 'pnu': value,
                    'items': [{'code': r['zone_cls_cd'], 'name': r['zone_cls_nm'], 'note': r['note']} for r in rows]}
        if operation == 'nearest-parcel':
            query = json.loads(value or '{}')
            lat, lng = query.get('lat'), query.get('lng')
            if lat is None or lng is None:
                return {'status': 'missing'}
            with connection.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute('''SELECT pnu,
                                         ST_Distance(geom, ST_Transform(ST_SetSRID(ST_MakePoint(%s,%s),4326),5174)) AS dist_m
                                  FROM public.master_land
                                  WHERE geom IS NOT NULL
                                  ORDER BY geom <-> ST_Transform(ST_SetSRID(ST_MakePoint(%s,%s),4326),5174)
                                  LIMIT 1''', (lng, lat, lng, lat))
                row = cursor.fetchone()
            if not row:
                return {'status': 'missing'}
            return {'status': 'ready', 'pnu': row['pnu'], 'distanceM': float(row['dist_m'])}
        with connection.cursor(cursor_factory=RealDictCursor) as cursor:
            if operation == 'catalog':
                cursor.execute('''
                    SELECT "매물번호" AS "sourceId", "거래가격" AS "askingPrice",
                           "대지면적" AS "landArea", "연면적" AS "floorArea",
                           "층정보" AS "floorInfo", "구" AS district, "동" AS neighborhood,
                           "매물특징" AS description, "대지위치" AS address, pnu, "상태" AS status,
                           "주용도코드명" AS "mainUse",
                           lat AS "sourceLat", lng AS "sourceLng",
                           CASE WHEN ST_SRID(geom)=5174 AND GeometryType(geom)='POINT'
                                THEN ST_Y(ST_Transform(geom,4326)) END AS latitude,
                           CASE WHEN ST_SRID(geom)=5174 AND GeometryType(geom)='POINT'
                                THEN ST_X(ST_Transform(geom,4326)) END AS longitude,
                           (SELECT ST_Distance(ST_SetSRID(ST_MakePoint(n.lng,n.lat),4326)::geography,
                                               ST_SetSRID(ST_MakePoint(s.lng,s.lat),4326)::geography)
                            FROM public.seoul_subway_stations s WHERE s.lat IS NOT NULL
                            ORDER BY ST_SetSRID(ST_MakePoint(s.lng,s.lat),4326)::geography
                                     <-> ST_SetSRID(ST_MakePoint(n.lng,n.lat),4326)::geography
                            LIMIT 1) AS "subwayDistM"
                    FROM public.naver n ORDER BY "매물번호"
                ''')
                return {'observedAt': datetime.now(timezone.utc).isoformat(), 'rows': cursor.fetchall()}
            cursor.execute('''
                SELECT ST_IsValid(geom) AS valid, ST_SRID(geom) AS srid,
                       CASE WHEN ST_IsValid(geom) AND ST_SRID(geom)=5174
                            THEN ST_AsGeoJSON(ST_ForcePolygonCCW(ST_Transform(geom,4326)))::json
                       END AS geometry
                FROM public.seoul_parcel_map WHERE pnu=%s LIMIT 2
            ''', (value,))
            rows = cursor.fetchall()
            if len(rows) != 1:
                return {'status': 'ambiguous' if rows else 'missing', 'pnu': value}
            row = rows[0]
            if not row['valid'] or row['srid'] != 5174 or row['geometry'] is None:
                return {'status': 'invalid', 'pnu': value}
            return {'status': 'ready', 'pnu': value, 'geometry': row['geometry'], 'source': 'seoul_parcel_map'}
    finally:
        connection.rollback()
        connection.close()


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        print(json.dumps(read(*sys.argv[1:]), ensure_ascii=False, default=str, allow_nan=False))
    except Exception:
        # Never send connection details, credentials, or raw SQL errors to the browser.
        print(json.dumps({'status': 'error', 'reason': 'LOCAL_DATA_UNAVAILABLE'}))
        sys.exit(1)
