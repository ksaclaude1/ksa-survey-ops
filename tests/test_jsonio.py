"""원자적 저장이 다른 쪽(화면·--resume)이 잠깐 열어 둔 파일 때문에 실패하지 않는지."""
import json
import threading

from uploader.jsonio import write_json_atomic


def test_write_waits_out_a_reader_holding_the_file(tmp_path):
    path = tmp_path / 'job.json'
    path.write_text('{"v": 1}', encoding='utf-8')
    reader = open(path, encoding='utf-8')  # Windows: 열린 파일은 os.replace 대상이 될 수 없다(WinError 5)
    threading.Timer(0.1, reader.close).start()

    write_json_atomic(str(path), {'v': 2})

    assert json.loads(path.read_text(encoding='utf-8')) == {'v': 2}
