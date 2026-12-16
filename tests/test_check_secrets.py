from scripts.check_secrets import main


def test_check_secrets_flags_patterns(tmp_path):
    bad = tmp_path / 'bad.txt'
    bad.write_text('token = "GOCSPX-abc"\n', encoding='utf-8')
    assert main([str(bad)]) == 1

    clean = tmp_path / 'clean.txt'
    clean.write_text('no secrets here\n', encoding='utf-8')
    assert main([str(clean)]) == 0


def test_check_secrets_warns_on_unreadable_path(tmp_path, capsys):
    missing = tmp_path / 'gone.txt'
    assert main([str(missing)]) == 0
    assert str(missing) in capsys.readouterr().err
