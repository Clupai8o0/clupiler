use super::*;
use std::fs;
use tempfile::tempdir;

pub(super) fn tar_bytes(name: &str, link: Option<&str>) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_mode(0o755);
    if let Some(link) = link {
        header.set_entry_type(tar::EntryType::Symlink);
        header.set_size(0);
        header.set_link_name(link).unwrap();
    } else {
        header.set_size(7);
    }
    // Raw header makes a traversal fixture tar::Builder would normally reject.
    header.as_mut_bytes()[..name.len()].copy_from_slice(name.as_bytes());
    header.set_cksum();
    builder
        .append(
            &header,
            if link.is_some() {
                &b""[..]
            } else {
                &b"fixture"[..]
            },
        )
        .unwrap();
    builder.into_inner().unwrap()
}

#[test]
fn tar_unpack_rejects_traversal_and_outside_links() {
    for (name, link) in [
        ("../escape", None),
        ("/escape", None),
        ("link", Some("../../outside")),
        ("link", Some("/outside")),
    ] {
        let dir = tempdir().unwrap();
        assert!(
            archive::unpack_tar(&tar_bytes(name, link)[..], dir.path()).is_err(),
            "{name}"
        );
    }
    let dir = tempdir().unwrap();
    archive::unpack_tar(&tar_bytes("bin/program", None)[..], dir.path()).unwrap();
    assert_eq!(
        fs::read(dir.path().join("bin/program")).unwrap(),
        b"fixture"
    );
}

#[test]
fn tar_metadata_is_bounded_before_the_parser_allocates_it() {
    let dir = tempdir().unwrap();
    for kind in [b'L', b'K', b'x', b'g'] {
        let mut header = tar::Header::new_gnu();
        header.set_path("metadata").unwrap();
        header.set_mode(0o600);
        header.set_entry_type(tar::EntryType::new(kind));
        header.set_size(100 * 1024 * 1024);
        header.set_cksum();
        assert!(archive::unpack_tar(&header.as_bytes()[..], dir.path()).is_err());
    }
}

#[cfg(unix)]
#[test]
fn links_that_change_meaning_after_rename_are_refused() {
    let dir = tempdir().unwrap();
    let tree = dir.path().join("staging");
    fs::create_dir(&tree).unwrap();
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(7);
    header.set_mode(0o755);
    header.set_cksum();
    builder
        .append_data(&mut header, "program", &b"fixture"[..])
        .unwrap();
    for (name, target) in [("inside", "."), ("bad", "inside/../staging/program")] {
        let mut link = tar::Header::new_gnu();
        link.set_size(0);
        link.set_mode(0o755);
        link.set_entry_type(tar::EntryType::Symlink);
        link.set_link_name(target).unwrap();
        link.set_cksum();
        builder.append_data(&mut link, name, &b""[..]).unwrap();
    }
    assert!(archive::unpack_tar(&builder.into_inner().unwrap()[..], &tree).is_err());
}

fn zip_bytes(name: &str, data: &[u8], mode: u32) -> Vec<u8> {
    let mut crc = !0u32;
    for byte in data {
        crc ^= *byte as u32;
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    crc = !crc;
    let mut bytes = Vec::new();
    bytes.extend(0x04034b50u32.to_le_bytes());
    for n in [20u16, 0, 0, 0, 0] {
        bytes.extend(n.to_le_bytes());
    }
    for n in [crc, data.len() as u32, data.len() as u32] {
        bytes.extend(n.to_le_bytes());
    }
    bytes.extend((name.len() as u16).to_le_bytes());
    bytes.extend(0u16.to_le_bytes());
    bytes.extend(name.as_bytes());
    bytes.extend(data);
    let start = bytes.len() as u32;
    bytes.extend(0x02014b50u32.to_le_bytes());
    for n in [0x0314u16, 20, 0, 0, 0, 0] {
        bytes.extend(n.to_le_bytes());
    }
    for n in [crc, data.len() as u32, data.len() as u32] {
        bytes.extend(n.to_le_bytes());
    }
    for n in [name.len() as u16, 0, 0, 0, 0] {
        bytes.extend(n.to_le_bytes());
    }
    bytes.extend((mode << 16).to_le_bytes());
    bytes.extend(0u32.to_le_bytes());
    bytes.extend(name.as_bytes());
    let length = bytes.len() as u32 - start;
    bytes.extend(0x06054b50u32.to_le_bytes());
    for n in [0u16, 0, 1, 1] {
        bytes.extend(n.to_le_bytes());
    }
    bytes.extend(length.to_le_bytes());
    bytes.extend(start.to_le_bytes());
    bytes.extend(0u16.to_le_bytes());
    bytes
}

#[test]
fn system_zip_extraction_streams_regular_files_and_refuses_unsafe_entries() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("download.zip");
    let tree = dir.path().join("tree");
    fs::create_dir(&tree).unwrap();
    fs::write(&file, zip_bytes("bin/program", b"fixture", 0o100755)).unwrap();
    archive::unpack(&file, "download.zip", &tree, "bin/program").unwrap();
    assert_eq!(fs::read(tree.join("bin/program")).unwrap(), b"fixture");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_ne!(
            fs::metadata(tree.join("bin/program"))
                .unwrap()
                .permissions()
                .mode()
                & 0o111,
            0
        );
    }
    fs::write(&file, zip_bytes("program-link", b"bin/program", 0o120777)).unwrap();
    archive::unpack(&file, "download.zip", &tree, "program-link").unwrap();
    assert_eq!(fs::read(tree.join("program-link")).unwrap(), b"fixture");
    for (name, mode) in [
        ("../escape", 0o100644),
        ("outside", 0o120777),
        ("-p-", 0o100644),
    ] {
        fs::write(&file, zip_bytes(name, b"../../outside", mode)).unwrap();
        assert!(archive::unpack(&file, "download.zip", &tree, "program").is_err());
    }
    assert!(!dir.path().join("escape").exists());
}

#[cfg(unix)]
#[test]
fn system_bzip2_extraction_and_internal_tar_links_work() {
    let dir = tempdir().unwrap();
    let source = dir.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("program"), b"fixture").unwrap();
    std::os::unix::fs::symlink("program", source.join("alias")).unwrap();
    let archive_file = dir.path().join("program.tar.bz2");
    let status = Command::new(if cfg!(target_os = "macos") {
        "/usr/bin/tar"
    } else {
        "tar"
    })
    .arg("-cjf")
    .arg(&archive_file)
    .arg("-C")
    .arg(&source)
    .arg("program")
    .arg("alias")
    .status()
    .unwrap();
    assert!(status.success());
    let tree = dir.path().join("tree");
    fs::create_dir(&tree).unwrap();
    archive::unpack(&archive_file, "program.tar.bz2", &tree, "program").unwrap();
    assert_eq!(fs::read(tree.join("program")).unwrap(), b"fixture");
    assert_eq!(fs::read(tree.join("alias")).unwrap(), b"fixture");
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(7);
    header.set_mode(0o755);
    header.set_cksum();
    builder
        .append_data(&mut header, "lib/program", &b"fixture"[..])
        .unwrap();
    let mut link = tar::Header::new_gnu();
    link.set_size(0);
    link.set_mode(0o755);
    link.set_entry_type(tar::EntryType::Symlink);
    link.set_link_name("../lib/program").unwrap();
    link.set_cksum();
    builder
        .append_data(&mut link, "bin/program", &b""[..])
        .unwrap();
    let bytes = builder.into_inner().unwrap();
    let tree = dir.path().join("links");
    fs::create_dir(&tree).unwrap();
    archive::unpack_tar(&bytes[..], &tree).unwrap();
    let moved = dir.path().join("moved");
    fs::rename(&tree, &moved).unwrap();
    archive::check_tree(&moved).unwrap();
    assert_eq!(fs::read(moved.join("bin/program")).unwrap(), b"fixture");
}

#[test]
fn zip_metadata_accepts_unix_dos_and_unspecified_file_types() {
    for (field, kind) in [
        ("?rw-------", b'?'),
        ("?---------", b'?'),
        ("-rw-a--", b'-'),
        ("drwx---", b'd'),
        ("lrwxrwxrwx", b'l'),
    ] {
        assert_eq!(archive::entry_mode(field, true).unwrap().0, kind, "{field}");
    }
    assert!(archive::entry_mode("not-metadata", true).is_none());
}

#[cfg(unix)]
#[test]
fn tar_directories_and_files_never_keep_other_users_write_bits() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let mut builder = tar::Builder::new(Vec::new());
    let mut directory = tar::Header::new_gnu();
    directory.set_mode(0o777);
    directory.set_size(0);
    directory.set_entry_type(tar::EntryType::Directory);
    directory.set_cksum();
    builder
        .append_data(&mut directory, "bin", &b""[..])
        .unwrap();
    let mut file = tar::Header::new_gnu();
    file.set_mode(0o777);
    file.set_size(7);
    file.set_cksum();
    builder
        .append_data(&mut file, "bin/program", &b"fixture"[..])
        .unwrap();
    archive::unpack_tar(&builder.into_inner().unwrap()[..], dir.path()).unwrap();
    for path in [dir.path().join("bin"), dir.path().join("bin/program")] {
        assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o022, 0);
    }
}

#[test]
fn reverse_hard_link_chains_resolve_without_repeated_directory_scans() {
    let dir = tempdir().unwrap();
    let mut builder = tar::Builder::new(Vec::new());
    let mut file = tar::Header::new_gnu();
    file.set_mode(0o755);
    file.set_size(7);
    file.set_cksum();
    builder
        .append_data(&mut file, "program", &b"fixture"[..])
        .unwrap();
    for n in 0..1000 {
        let target = if n == 999 {
            "program".into()
        } else {
            format!("link-{}", n + 1)
        };
        let mut link = tar::Header::new_gnu();
        link.set_size(0);
        link.set_mode(0o755);
        link.set_entry_type(tar::EntryType::Link);
        link.set_link_name(target).unwrap();
        link.set_cksum();
        builder
            .append_data(&mut link, format!("link-{n}"), &b""[..])
            .unwrap();
    }
    archive::unpack_tar(&builder.into_inner().unwrap()[..], dir.path()).unwrap();
    assert_eq!(fs::read(dir.path().join("link-0")).unwrap(), b"fixture");
}

#[cfg(unix)]
#[test]
fn archive_links_resolve_in_dependency_order_and_cycles_fail() {
    for cycle in [false, true] {
        let dir = tempdir().unwrap();
        let mut builder = tar::Builder::new(Vec::new());
        let mut file = tar::Header::new_gnu();
        file.set_size(7);
        file.set_mode(0o755);
        file.set_cksum();
        builder
            .append_data(&mut file, "program", &b"fixture"[..])
            .unwrap();
        for (name, target) in [
            ("./alias", "launcher"),
            ("./launcher", if cycle { "alias" } else { "program" }),
        ] {
            let mut link = tar::Header::new_gnu();
            link.set_size(0);
            link.set_mode(0o755);
            link.set_entry_type(tar::EntryType::Symlink);
            link.set_link_name(target).unwrap();
            link.set_cksum();
            builder.append_data(&mut link, name, &b""[..]).unwrap();
        }
        let result = archive::unpack_tar(&builder.into_inner().unwrap()[..], dir.path());
        if cycle {
            assert!(result.is_err());
        } else {
            result.unwrap();
            assert_eq!(fs::read(dir.path().join("alias")).unwrap(), b"fixture");
        }
    }
}
