<?php

namespace App\Services;

use PhpOffice\PhpSpreadsheet\Cell\DataType;
use PhpOffice\PhpSpreadsheet\Spreadsheet;
use PhpOffice\PhpSpreadsheet\Worksheet\Worksheet;

/**
 * Sales counts (جرد مبيعات): a session tied to ONE shop Excel file (required), with the file's
 * date and the count's date. Every scan is looked up in that file only. A piece that is not in the
 * file waits for a decision: "missing" (ناقص) or "added" (أضيف بتفاصيله).
 * Stored as JSON files; scans from several devices (Honeywell + laptop) are serialized with flock.
 */
class SalesCount
{
    public const STATUSES = ['found', 'pending', 'missing', 'added'];

    public const DETAIL_KEYS = ['item_name', 'category', 'karat', 'weight', 'price', 'making_charge', 'note'];

    private string $dir;

    public function __construct(private InventoryStore $store, ?string $dir = null)
    {
        $this->dir = $dir ?? storage_path('app/private/sales');
        if (! is_dir($this->dir)) {
            @mkdir($this->dir, 0775, true);
        }
    }

    public static function validId(string $id): bool
    {
        return (bool) preg_match('/^s[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/', $id);
    }

    public static function validDate(?string $d): bool
    {
        return is_string($d) && preg_match('/^\d{4}-\d{2}-\d{2}$/', $d) && checkdate((int) substr($d, 5, 2), (int) substr($d, 8, 2), (int) substr($d, 0, 4));
    }

    private function path(string $id): string
    {
        return $this->dir.'/'.$id.'.json';
    }

    private function fileName(string $fileId): string
    {
        $p = $this->store->sourceFiles()[$fileId] ?? null;

        return $p ? basename($p) : '';
    }

    public function create(array $in): array
    {
        $now = now();
        $s = [
            'id' => 's'.$now->format('Ymd-His').'-'.bin2hex(random_bytes(3)),
            'name' => mb_substr(trim((string) ($in['name'] ?? '')), 0, 80) ?: 'جرد مبيعات '.$in['count_date'],
            'file_id' => $in['file_id'],
            'file_name' => $this->fileName($in['file_id']),
            'file_date' => $in['file_date'],
            'count_date' => $in['count_date'],
            'note' => mb_substr(trim((string) ($in['note'] ?? '')), 0, 300),
            'created_at' => $now->toIso8601String(),
            'updated_at' => $now->toIso8601String(),
            'rows' => [],
        ];
        file_put_contents($this->path($s['id']), json_encode($s, JSON_UNESCAPED_UNICODE));

        return $s;
    }

    public function get(string $id): ?array
    {
        if (! self::validId($id) || ! is_file($this->path($id))) {
            return null;
        }
        $d = json_decode((string) file_get_contents($this->path($id)), true);

        return is_array($d) ? $d : null;
    }

    /** Read-modify-write under an exclusive lock. $fn returns [newSession|null, result]. */
    private function mutate(string $id, callable $fn): ?array
    {
        if (! self::validId($id) || ! is_file($this->path($id))) {
            return null;
        }
        $fh = fopen($this->path($id), 'c+');
        flock($fh, LOCK_EX);
        try {
            $s = json_decode((string) stream_get_contents($fh), true);
            if (! is_array($s)) {
                return null;
            }
            [$new, $result] = $fn($s);
            if ($new !== null) {
                $new['updated_at'] = now()->toIso8601String();
                ftruncate($fh, 0);
                rewind($fh);
                fwrite($fh, json_encode($new, JSON_UNESCAPED_UNICODE));
                fflush($fh);
            }

            return ['session' => $new ?? $s, 'result' => $result];
        } finally {
            flock($fh, LOCK_UN);
            fclose($fh);
        }
    }

    public function all(bool $trash = false): array
    {
        $out = [];
        foreach (glob($this->dir.'/s*.json') ?: [] as $p) {
            $d = json_decode((string) file_get_contents($p), true);
            if (is_array($d) && empty($d['deleted_at']) === ! $trash) {
                $out[] = $this->head($d);
            }
        }
        usort($out, fn ($a, $b) => strcmp($b['created_at'], $a['created_at']));

        return $out;
    }

    public function head(array $s): array
    {
        return ['id' => $s['id'], 'name' => $s['name'], 'file_id' => $s['file_id'], 'file_name' => $s['file_name'],
            'file_exists' => isset($this->store->sourceFiles()[$s['file_id']]),
            'update_files' => array_map(fn ($u) => $u + ['exists' => isset($this->store->sourceFiles()[$u['id']])], $s['update_files'] ?? []),
            'file_date' => $s['file_date'], 'count_date' => $s['count_date'], 'note' => $s['note'] ?? '',
            'created_at' => $s['created_at'], 'updated_at' => $s['updated_at'], 'deleted_at' => $s['deleted_at'] ?? null,
            'summary' => $this->summary($s)];
    }

    /** Records of the session's file by normalized barcode. */
    private function records(string $fileId): array
    {
        if (! isset($this->store->sourceFiles()[$fileId])) {
            return [];
        }

        return $this->store->combined($fileId)['records'];
    }

    /** The session's file plus its update files (an update file's row wins for the same barcode). */
    private function recordsFor(array $s): array
    {
        $recs = $this->records($s['file_id']);
        foreach ($s['update_files'] ?? [] as $u) {
            foreach ($this->records($u['id']) as $key => $list) {
                $recs[$key] = $list;
            }
        }

        return $recs;
    }

    public const COMPARE_KEYS = ['item_name', 'category', 'karat', 'weight', 'price', 'making_charge', 'status'];

    /**
     * Add an update file to the session (the original file stays). Every scanned piece is re-checked
     * against it: pieces that were not found become found, found pieces get the file's newer details.
     */
    public function addUpdateFile(string $id, string $fileId): ?array
    {
        return $this->mutate($id, function (array $s) use ($fileId) {
            if (! isset($this->store->sourceFiles()[$fileId])) {
                return [null, ['error' => 'الملف غير موجود']];
            }
            if ($fileId === $s['file_id']) {
                return [null, ['error' => 'ده نفس ملف المقارنة الأساسي — اختار ملف التحديث']];
            }
            foreach ($s['update_files'] ?? [] as $u) {
                if ($u['id'] === $fileId) {
                    return [null, ['error' => 'ملف التحديث ده متضاف للجرد قبل كده']];
                }
            }
            $name = $this->fileName($fileId);
            $recs = $this->records($fileId);
            $mainRecs = $this->records($s['file_id']);
            $found = [];
            $updated = [];
            foreach ($s['rows'] as $i => $r) {
                $hit = self::lookupRow($recs, $r['key']);
                if (! $hit) {
                    continue;
                }
                $row = &$s['rows'][$i];
                if ($r['status'] !== 'found') {
                    $found[] = ['barcode' => $r['barcode'], 'before' => $r['status'], 'fields' => $hit['fields']];
                    $row['status'] = 'found';
                    $row['details'] = [];
                } else {
                    $changes = [];
                    foreach (self::COMPARE_KEYS as $k) {
                        $old = trim((string) ($r['fields'][$k] ?? ''));
                        $new = trim((string) ($hit['fields'][$k] ?? ''));
                        if ($new !== '' && $old !== $new && ! (is_numeric($old) && is_numeric($new) && (float) $old === (float) $new)) {
                            $changes[$k] = ['old' => $old, 'new' => $new];
                        }
                    }
                    if (! $changes) {
                        unset($row);

                        continue;
                    }
                    $updated[] = ['barcode' => $r['barcode'], 'fields' => $hit['fields'], 'changes' => $changes];
                }
                $row['fields'] = $hit['fields'];
                $row['file_row'] = $hit['row'];
                $row['dup'] = $hit['dup'];
                $row['source'] = $name;
                unset($row);
            }
            $newItems = 0;
            foreach ($recs as $key => $l) {
                if (! isset($mainRecs[$key])) {
                    $newItems++;
                }
            }
            $s['update_files'][] = ['id' => $fileId, 'name' => $name, 'added_at' => now()->toIso8601String(),
                'found' => count($found), 'updated' => count($updated), 'new_items' => $newItems];

            return [$s, ['file' => $name, 'found' => $found, 'updated' => $updated, 'new_items' => $newItems, 'records' => count($recs)]];
        });
    }

    private static function lookupRow(array $records, string $key): ?array
    {
        $list = $records[$key] ?? [];
        if (! $list && preg_match('/^\d+$/', $key)) {   // scanned 000464, stored as 464 (or the reverse)
            $want = ltrim($key, '0');
            foreach ($records as $k => $l) {
                if (preg_match('/^\d+$/', (string) $k) && ltrim((string) $k, '0') === $want) {
                    $list = array_merge($list, $l);
                }
            }
        }

        return $list ? ['fields' => $list[0]['fields'], 'extra' => $list[0]['extra'] ?? [], 'row' => $list[0]['location']['row'] ?? null,
            'dup' => count($list) > 1] : null;
    }

    /** Add a scan. Returns ['session', 'result' => ['row' => ..., 'repeat' => bool]]. */
    public function scan(string $id, string $barcode, string $device = ''): ?array
    {
        $barcode = mb_substr(trim($barcode), 0, 64);
        $key = InventoryParser::normalizeKey($barcode);
        if ($key === '') {
            return null;
        }

        return $this->mutate($id, function (array $s) use ($barcode, $key, $device) {
            foreach ($s['rows'] as $i => $r) {
                if ($r['key'] === $key) {
                    $s['rows'][$i]['times']++;
                    $s['rows'][$i]['last_ts'] = now()->toIso8601String();

                    return [$s, ['row' => $s['rows'][$i], 'repeat' => true]];
                }
            }
            $hit = self::lookupRow($this->recordsFor($s), $key);
            $row = [
                'rid' => bin2hex(random_bytes(4)),
                'ts' => now()->toIso8601String(),
                'last_ts' => now()->toIso8601String(),
                'device' => mb_substr(trim($device), 0, 40),
                'barcode' => $hit['fields']['barcode'] ?? $barcode,
                'key' => $key,
                'times' => 1,
                'status' => $hit ? 'found' : 'pending',
                'fields' => $hit['fields'] ?? [],
                'file_row' => $hit['row'] ?? null,
                'dup' => $hit['dup'] ?? false,
                'details' => [],
            ];
            $s['rows'][] = $row;

            return [$s, ['row' => $row, 'repeat' => false]];
        });
    }

    public static function cleanDetails($d): array
    {
        $out = [];
        foreach (self::DETAIL_KEYS as $k) {
            $v = trim((string) (is_array($d) ? ($d[$k] ?? '') : ''));
            if (in_array($k, ['weight', 'price', 'making_charge'], true)) {
                $v = strtr($v, ['٠' => '0', '١' => '1', '٢' => '2', '٣' => '3', '٤' => '4', '٥' => '5', '٦' => '6', '٧' => '7', '٨' => '8', '٩' => '9', '٫' => '.', ',' => '.']);
            }
            if ($v !== '') {
                $out[$k] = mb_substr($v, 0, $k === 'note' ? 200 : 60);
            }
        }

        return $out;
    }

    /** Decide a not-found row: missing | added (with details) | pending (undo). Found rows can be removed with 'remove'. */
    public function resolve(string $id, string $rid, string $action, array $details = []): ?array
    {
        return $this->mutate($id, function (array $s) use ($rid, $action, $details) {
            foreach ($s['rows'] as $i => $r) {
                if ($r['rid'] !== $rid) {
                    continue;
                }
                if ($action === 'remove') {
                    array_splice($s['rows'], $i, 1);

                    return [$s, ['removed' => true]];
                }
                if ($r['status'] === 'found' || ! in_array($action, ['missing', 'added', 'pending'], true)) {
                    return [null, ['error' => 'لا يمكن تغيير حالة هذه القطعة']];
                }
                $s['rows'][$i]['status'] = $action;
                $s['rows'][$i]['details'] = $action === 'added' ? self::cleanDetails($details) : ($action === 'missing' ? self::cleanDetails(['note' => $details['note'] ?? '']) : []);
                $s['rows'][$i]['decided_at'] = now()->toIso8601String();

                return [$s, ['row' => $s['rows'][$i]]];
            }

            return [null, ['error' => 'الصف غير موجود']];
        });
    }

    /** Edit header fields; changing the file re-checks every scan against the new file. */
    public function update(string $id, array $in): ?array
    {
        return $this->mutate($id, function (array $s) use ($in) {
            foreach (['file_date', 'count_date'] as $k) {
                if (isset($in[$k]) && self::validDate($in[$k])) {
                    $s[$k] = $in[$k];
                }
            }
            if (isset($in['name']) && trim((string) $in['name']) !== '') {
                $s['name'] = mb_substr(trim((string) $in['name']), 0, 80);
            }
            if (isset($in['note'])) {
                $s['note'] = mb_substr(trim((string) $in['note']), 0, 300);
            }
            if (! empty($in['file_id']) && $in['file_id'] !== $s['file_id'] && isset($this->store->sourceFiles()[$in['file_id']])) {
                $s['file_id'] = $in['file_id'];
                $s['file_name'] = $this->fileName($in['file_id']);
                $recs = $this->recordsFor($s);
                foreach ($s['rows'] as $i => $r) {
                    $hit = self::lookupRow($recs, $r['key']);
                    $s['rows'][$i]['fields'] = $hit['fields'] ?? [];
                    $s['rows'][$i]['file_row'] = $hit['row'] ?? null;
                    $s['rows'][$i]['dup'] = $hit['dup'] ?? false;
                    if ($hit) {
                        $s['rows'][$i]['status'] = 'found';
                    } elseif ($r['status'] === 'found') {
                        $s['rows'][$i]['status'] = 'pending';
                    }
                }
            }

            return [$s, null];
        });
    }

    public function setDeleted(string $id, bool $deleted): bool
    {
        $res = $this->mutate($id, function (array $s) use ($deleted) {
            if (empty($s['deleted_at']) !== $deleted) {
                return [null, false];
            }
            $s['deleted_at'] = $deleted ? now()->toIso8601String() : null;

            return [$s, true];
        });

        return (bool) ($res['result'] ?? false);
    }

    /** Items of the file that were not scanned. */
    public function unscanned(array $s): array
    {
        $seen = [];
        foreach ($s['rows'] as $r) {
            $seen[$r['key']] = true;
        }
        $out = [];
        foreach ($this->recordsFor($s) as $key => $list) {
            if (! isset($seen[$key])) {
                foreach ($list as $rec) {
                    $out[] = ['barcode' => $rec['fields']['barcode'] ?? $key, 'fields' => $rec['fields'], 'file_row' => $rec['location']['row'] ?? null];
                }
            }
        }
        usort($out, fn ($a, $b) => ($a['file_row'] ?? 0) <=> ($b['file_row'] ?? 0));

        return $out;
    }

    private static function num($v): float
    {
        return is_numeric($v) ? (float) $v : 0.0;
    }

    public function summary(array $s): array
    {
        $c = array_fill_keys(self::STATUSES, 0);
        $w = ['found' => 0.0, 'added' => 0.0];
        $scans = 0;
        foreach ($s['rows'] as $r) {
            $c[$r['status']] = ($c[$r['status']] ?? 0) + 1;
            $scans += $r['times'];
            if ($r['status'] === 'found') {
                $w['found'] += self::num($r['fields']['weight'] ?? null);
            } elseif ($r['status'] === 'added') {
                $w['added'] += self::num($r['details']['weight'] ?? null);
            }
        }
        $inFile = 0;
        foreach ($this->recordsFor($s) as $list) {
            $inFile += count($list);
        }

        return $c + [
            'scans' => $scans,
            'pieces' => count($s['rows']),
            'in_file' => $inFile,
            'unscanned' => max(0, $inFile - $c['found']),
            'weight_found' => round($w['found'], 3),
            'weight_added' => round($w['added'], 3),
        ];
    }

    // ---------------------------------------------------------------- Excel

    public function workbook(array $s): Spreadsheet
    {
        $book = new Spreadsheet;
        $sum = $book->getActiveSheet();
        $sum->setTitle('ملخص');
        $this->fillSummary($sum, $s);

        $labels = ['found' => 'موجودة في الملف', 'pending' => 'لم يُحدد', 'missing' => 'ناقص', 'added' => 'مضاف'];
        $sheets = [
            'الممسوح' => fn ($r) => true,
            'ناقص' => fn ($r) => $r['status'] === 'missing',
            'مضاف' => fn ($r) => $r['status'] === 'added',
            'لم يُحدد' => fn ($r) => $r['status'] === 'pending',
        ];
        foreach ($sheets as $title => $filter) {
            $sh = new Worksheet($book, $title);
            $book->addSheet($sh);
            $sh->setRightToLeft(true);
            $sh->fromArray(['#', 'الباركود', 'اسم القطعة', 'الفئة', 'العيار', 'الوزن (جم)', 'المصنعية', 'السعر', 'النتيجة', 'مرات المسح', 'الجهاز', 'وقت المسح', 'صف الملف', 'ملاحظة'], null, 'A1');
            $r = 2;
            foreach (array_values(array_filter($s['rows'], $filter)) as $i => $row) {
                $f = $row['status'] === 'added' ? $row['details'] : $row['fields'];
                $ts = \Illuminate\Support\Carbon::parse($row['ts'])->setTimezone(config('app.timezone'));
                $sh->fromArray([$i + 1, null, $f['item_name'] ?? '', $f['category'] ?? '', $f['karat'] ?? '', null, null, null,
                    $labels[$row['status']].($row['dup'] ? ' (مكرر في الملف)' : ''), $row['times'], $row['device'], $ts->format('Y-m-d H:i'),
                    $row['file_row'] ?? '', $row['details']['note'] ?? ''], null, 'A'.$r);
                $sh->setCellValueExplicit('B'.$r, (string) $row['barcode'], DataType::TYPE_STRING);
                $this->nums($sh, $r, $f, ['F' => 'weight', 'G' => 'making_charge', 'H' => 'price']);
                if ($row['status'] !== 'found') {
                    $sh->getStyle("A$r:N$r")->getFont()->getColor()->setRGB($row['status'] === 'added' ? '1565C0' : 'C62828');
                }
                $r++;
            }
            $this->style($sh, 'N', $r - 1);
        }

        $sh = new Worksheet($book, 'في الملف ولم يُمسح');
        $book->addSheet($sh);
        $sh->setRightToLeft(true);
        $sh->fromArray(['#', 'الباركود', 'اسم القطعة', 'الفئة', 'العيار', 'الوزن (جم)', 'المصنعية', 'السعر', 'صف الملف'], null, 'A1');
        $r = 2;
        foreach ($this->unscanned($s) as $i => $u) {
            $f = $u['fields'];
            $sh->fromArray([$i + 1, null, $f['item_name'] ?? '', $f['category'] ?? '', $f['karat'] ?? '', null, null, null, $u['file_row']], null, 'A'.$r);
            $sh->setCellValueExplicit('B'.$r, (string) $u['barcode'], DataType::TYPE_STRING);
            $this->nums($sh, $r, $f, ['F' => 'weight', 'G' => 'making_charge', 'H' => 'price']);
            $r++;
        }
        $this->style($sh, 'I', $r - 1);
        $book->setActiveSheetIndex(0);

        return $book;
    }

    private function nums(Worksheet $sh, int $r, array $f, array $cols): void
    {
        foreach ($cols as $col => $k) {
            $v = $f[$k] ?? '';
            is_numeric($v) ? $sh->setCellValue($col.$r, (float) $v) : $sh->setCellValueExplicit($col.$r, (string) $v, DataType::TYPE_STRING);
        }
    }

    private function fillSummary(Worksheet $sh, array $s): void
    {
        $sh->setRightToLeft(true);
        $m = $this->summary($s);
        $lines = [
            ['البيان', 'القيمة'],
            ['اسم الجرد', $s['name']],
            ['ملف المقارنة', $s['file_name']],
            ['تاريخ الملف', $s['file_date']],
            ['تاريخ الجرد', $s['count_date']],
            ['ملاحظات', $s['note'] ?? ''],
            ['قطع ممسوحة', $m['pieces']],
            ['عمليات المسح', $m['scans']],
            ['موجودة في الملف', $m['found']],
            ['ناقص', $m['missing']],
            ['مضاف', $m['added']],
            ['لم يُحدد', $m['pending']],
            ['عدد القطع في الملف', $m['in_file']],
            ['في الملف ولم يُمسح', $m['unscanned']],
            ['وزن الموجود (جم)', $m['weight_found']],
            ['وزن المضاف (جم)', $m['weight_added']],
        ];
        $sh->fromArray($lines, null, 'A1');
        $sh->getStyle('A1:B1')->getFont()->setBold(true);
        $sh->getStyle('A1:B1')->getFill()->setFillType('solid')->getStartColor()->setRGB('D4AF37');
        $sh->getStyle('A2:A'.count($lines))->getFont()->setBold(true);
        $sh->getColumnDimension('A')->setWidth(26);
        $sh->getColumnDimension('B')->setWidth(34);
    }

    private function style(Worksheet $sh, string $lastCol, int $lastRow): void
    {
        $sh->getStyle("A1:{$lastCol}1")->getFont()->setBold(true);
        $sh->getStyle("A1:{$lastCol}1")->getFill()->setFillType('solid')->getStartColor()->setRGB('D4AF37');
        foreach (range('A', $lastCol) as $c) {
            $sh->getColumnDimension($c)->setAutoSize(true);
        }
        $sh->freezePane('A2');
        if ($lastRow >= 2) {
            $sh->setAutoFilter("A1:{$lastCol}{$lastRow}");
        }
    }
}
