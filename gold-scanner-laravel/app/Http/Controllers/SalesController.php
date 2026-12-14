<?php

namespace App\Http\Controllers;

use App\Services\InventoryStore;
use App\Services\SalesCount;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/** جرد مبيعات: sessions compared with one required shop Excel file. */
class SalesController extends Controller
{
    public function __construct(private SalesCount $sales, private InventoryStore $store)
    {
    }

    private function full(array $s, bool $withUnscanned = true): array
    {
        $h = $this->sales->head($s);
        $h['rows'] = array_reverse($s['rows']);   // newest first
        if ($withUnscanned) {
            $h['unscanned'] = array_slice($this->sales->unscanned($s), 0, 3000);
        }

        return $h;
    }

    private function adminDenied(Request $request): ?JsonResponse
    {
        $admin = (string) config('goldscanner.admin_key');
        if ($admin !== '' && ! hash_equals($admin, (string) $request->header('X-Admin-Key', ''))) {
            return response()->json(['detail' => 'مفتاح المسؤول غير صحيح'], 401);
        }

        return null;
    }

    public function index(Request $request): JsonResponse
    {
        return response()->json(['sessions' => $this->sales->all($request->boolean('trash'))]);
    }

    public function store(Request $request): JsonResponse
    {
        $fileId = (string) $request->input('file_id', '');
        if (! preg_match('/^[0-9a-f]{12}$/', $fileId) || ! isset($this->store->sourceFiles()[$fileId])) {
            return response()->json(['detail' => 'لازم تختار ملف Excel للمقارنة'], 422);
        }
        foreach (['file_date' => 'تاريخ الملف', 'count_date' => 'تاريخ الجرد'] as $k => $label) {
            if (! SalesCount::validDate($request->input($k))) {
                return response()->json(['detail' => 'لازم تحدد '.$label], 422);
            }
        }
        $s = $this->sales->create($request->only(['name', 'note', 'file_date', 'count_date']) + ['file_id' => $fileId]);

        return response()->json(['session' => $this->full($s)]);
    }

    public function show(Request $request, string $id): JsonResponse
    {
        $s = $this->sales->get($id);
        if (! $s) {
            return response()->json(['detail' => 'الجرد غير موجود'], 404);
        }
        // cheap polling: nothing changed since ?since=
        if ($request->query('since') === $s['updated_at']) {
            return response()->json(['unchanged' => true, 'updated_at' => $s['updated_at']]);
        }

        return response()->json(['session' => $this->full($s)]);
    }

    public function update(Request $request, string $id): JsonResponse
    {
        $res = $this->sales->update($id, $request->only(['name', 'note', 'file_date', 'count_date', 'file_id']));

        return $res ? response()->json(['session' => $this->full($res['session'])]) : response()->json(['detail' => 'الجرد غير موجود'], 404);
    }

    /** Body: {"barcode", "device"} */
    public function scan(Request $request, string $id): JsonResponse
    {
        $s = $this->sales->get($id);
        if (! $s) {
            return response()->json(['detail' => 'الجرد غير موجود'], 404);
        }
        if (! empty($s['deleted_at'])) {
            return response()->json(['detail' => 'الجرد ده محذوف'], 422);
        }
        $res = $this->sales->scan($id, (string) $request->input('barcode', ''), (string) $request->input('device', ''));
        if (! $res) {
            return response()->json(['detail' => 'صيغة الباركود غير صالحة'], 422);
        }

        return response()->json($res['result'] + ['session' => $this->full($res['session'])]);
    }

    /** Body: {"rid", "action": missing|added|pending|remove, "details": {...}} */
    public function resolve(Request $request, string $id): JsonResponse
    {
        $res = $this->sales->resolve($id, (string) $request->input('rid', ''), (string) $request->input('action', ''),
            (array) $request->input('details', []));
        if (! $res) {
            return response()->json(['detail' => 'الجرد غير موجود'], 404);
        }
        if (! empty($res['result']['error'])) {
            return response()->json(['detail' => $res['result']['error']], 422);
        }

        return response()->json(['ok' => true, 'session' => $this->full($res['session'])]);
    }

    /** Body: {"file_id"} — add an update file and re-check the scanned pieces against it. */
    public function updateFile(Request $request, string $id): JsonResponse
    {
        $fileId = (string) $request->input('file_id', '');
        if (! preg_match('/^[0-9a-f]{12}$/', $fileId)) {
            return response()->json(['detail' => 'اختار ملف التحديث'], 422);
        }
        $res = $this->sales->addUpdateFile($id, $fileId);
        if (! $res) {
            return response()->json(['detail' => 'الجرد غير موجود'], 404);
        }
        if (! empty($res['result']['error'])) {
            return response()->json(['detail' => $res['result']['error']], 422);
        }

        return response()->json(['report' => $res['result'], 'session' => $this->full($res['session'])]);
    }

    public function destroy(Request $request, string $id): JsonResponse
    {
        if ($deny = $this->adminDenied($request)) {
            return $deny;
        }

        return $this->sales->setDeleted($id, true) ? response()->json(['ok' => true]) : response()->json(['detail' => 'الجرد غير موجود'], 404);
    }

    public function restore(Request $request, string $id): JsonResponse
    {
        if ($deny = $this->adminDenied($request)) {
            return $deny;
        }

        return $this->sales->setDeleted($id, false) ? response()->json(['ok' => true]) : response()->json(['detail' => 'الجرد مش في المحذوفات'], 404);
    }

    public function excel(string $id)
    {
        $s = $this->sales->get($id);
        if (! $s) {
            return response()->json(['detail' => 'الجرد غير موجود'], 404);
        }
        $book = $this->sales->workbook($s);
        $writer = \PhpOffice\PhpSpreadsheet\IOFactory::createWriter($book, 'Xlsx');
        $name = str_replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], '-', $s['name']).' - '.$s['count_date'].'.xlsx';

        return response()->streamDownload(function () use ($writer, $book) {
            $writer->save('php://output');
            $book->disconnectWorksheets();
        }, $name, ['Content-Type' => 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Cache-Control' => 'no-store']);
    }
}
