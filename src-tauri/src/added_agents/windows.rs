use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

type Handle = *mut c_void;

#[repr(C)]
struct Acl {
    revision: u8,
    reserved: u8,
    size: u16,
    count: u16,
    reserved2: u16,
}

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: Handle,
    inherit: i32,
}

#[repr(C)]
#[derive(Default)]
struct FileInformation {
    attributes: u32,
    created: [u32; 2],
    accessed: [u32; 2],
    written: [u32; 2],
    volume: u32,
    size_high: u32,
    size_low: u32,
    links: u32,
    index_high: u32,
    index_low: u32,
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
    fn GetTokenInformation(
        token: Handle,
        class: i32,
        data: Handle,
        size: u32,
        needed: *mut u32,
    ) -> i32;
    fn GetLengthSid(sid: Handle) -> u32;
    fn IsValidSid(sid: Handle) -> i32;
    fn EqualSid(first: Handle, second: Handle) -> i32;
    fn IsWellKnownSid(sid: Handle, kind: i32) -> i32;
    fn ConvertSidToStringSidW(sid: Handle, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut Handle,
        size: *mut u32,
    ) -> i32;
    fn GetSecurityInfo(
        object: Handle,
        kind: i32,
        information: u32,
        owner: *mut Handle,
        group: *mut Handle,
        dacl: *mut *mut Acl,
        sacl: *mut *mut Acl,
        descriptor: *mut Handle,
    ) -> u32;
    fn SetSecurityInfo(
        object: Handle,
        kind: i32,
        information: u32,
        owner: Handle,
        group: Handle,
        dacl: *mut Acl,
        sacl: *mut Acl,
    ) -> u32;
    fn GetSecurityDescriptorDacl(
        descriptor: Handle,
        present: *mut i32,
        dacl: *mut *mut Acl,
        defaulted: *mut i32,
    ) -> i32;
    fn IsValidAcl(acl: *const Acl) -> i32;
    fn GetAce(acl: *const Acl, index: u32, ace: *mut Handle) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
    fn LocalFree(memory: Handle) -> Handle;
    fn GetFileInformationByHandle(file: Handle, information: *mut FileInformation) -> i32;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        sharing: u32,
        security: *const SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
}

struct Local(Handle);
impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}

fn user() -> Option<Vec<u8>> {
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), 8, &mut token) == 0 {
            return None;
        }
        let mut needed = 0;
        GetTokenInformation(token, 1, null_mut(), 0, &mut needed);
        if needed == 0 || needed > 65536 {
            CloseHandle(token);
            return None;
        }
        let mut data = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
        let ok = GetTokenInformation(token, 1, data.as_mut_ptr().cast(), needed, &mut needed) != 0;
        CloseHandle(token);
        if !ok {
            return None;
        }
        let sid = *(data.as_ptr().cast::<Handle>());
        if IsValidSid(sid) == 0 {
            return None;
        }
        Some(std::slice::from_raw_parts(sid.cast::<u8>(), GetLengthSid(sid) as usize).to_vec())
    }
}

fn descriptor() -> Option<Local> {
    let mut user = user()?;
    unsafe {
        let mut text = null_mut();
        if ConvertSidToStringSidW(user.as_mut_ptr().cast(), &mut text) == 0 {
            return None;
        }
        let _text = Local(text.cast());
        let mut length = 0;
        while *text.add(length) != 0 && length < 256 {
            length += 1;
        }
        let sid = String::from_utf16(std::slice::from_raw_parts(text, length)).ok()?;
        let text: Vec<_> = format!("O:{sid}D:P(A;;FA;;;{sid})(A;;FA;;;SY)(A;;FA;;;BA)")
            .encode_utf16()
            .chain([0])
            .collect();
        let mut descriptor = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            text.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return None;
        }
        Some(Local(descriptor))
    }
}

fn owned(file: &File) -> Option<Local> {
    let mut user = user()?;
    unsafe {
        let mut descriptor = null_mut();
        let mut owner = null_mut();
        if GetSecurityInfo(
            file.as_raw_handle(),
            1,
            5,
            &mut owner,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        ) != 0
        {
            return None;
        }
        let descriptor = Local(descriptor);
        if owner.is_null()
            || IsValidSid(owner) == 0
            || EqualSid(owner, user.as_mut_ptr().cast()) == 0
        {
            return None;
        }
        Some(descriptor)
    }
}

pub(super) fn private(file: &File, single_link: bool) -> bool {
    let Some(descriptor) = owned(file) else {
        return false;
    };
    let Some(mut user) = user() else { return false };
    unsafe {
        let mut information = FileInformation::default();
        if GetFileInformationByHandle(file.as_raw_handle(), &mut information) == 0
            || information.attributes & 0x400 != 0
            || (single_link && information.links != 1)
        {
            return false;
        }
        let mut acl = null_mut();
        let mut present = 0;
        let mut defaulted = 0;
        if GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut acl, &mut defaulted) == 0
            || present == 0
            || acl.is_null()
            || IsValidAcl(acl) == 0
        {
            return false;
        }
        for index in 0..(*acl).count {
            let mut ace = null_mut();
            if GetAce(acl, index as u32, &mut ace) == 0 {
                return false;
            }
            let bytes = ace.cast::<u8>();
            if *bytes.add(1) & 8 != 0 || *bytes == 1 {
                continue;
            }
            if *bytes != 0 || u16::from_le_bytes([*bytes.add(2), *bytes.add(3)]) < 16 {
                return false;
            }
            let sid = bytes.add(8).cast();
            if IsValidSid(sid) == 0
                || (EqualSid(sid, user.as_mut_ptr().cast()) == 0
                    && IsWellKnownSid(sid, 22) == 0
                    && IsWellKnownSid(sid, 26) == 0)
            {
                return false;
            }
        }
    }
    true
}

pub(super) fn create_private(path: &Path) -> io::Result<File> {
    use std::os::windows::ffi::OsStrExt;
    let descriptor = descriptor().ok_or_else(io::Error::last_os_error)?;
    let attributes = SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        descriptor: descriptor.0,
        inherit: 0,
    };
    let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    unsafe {
        let handle = CreateFileW(
            path.as_ptr(),
            0x40020000,
            0,
            &attributes,
            1,
            0x80,
            null_mut(),
        );
        if handle == -1isize as Handle {
            return Err(io::Error::last_os_error());
        }
        Ok(File::from_raw_handle(handle))
    }
}

pub(super) fn private_directory(path: &Path) -> bool {
    directory_handle(path, 0x20000).is_ok_and(|file| private(&file, false))
}

fn directory_handle(path: &Path, access: u32) -> io::Result<File> {
    OpenOptions::new()
        .access_mode(access)
        .custom_flags(0x02200000)
        .open(path)
}

pub(super) fn native_path(path: PathBuf) -> PathBuf {
    let value = path.to_string_lossy();
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = value.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

pub(super) fn secure_directory(path: &Path) -> io::Result<()> {
    use std::os::windows::fs::MetadataExt;
    let file = directory_handle(path, 0x60000)?;
    let metadata = file.metadata()?;
    if owned(&file).is_none() || !metadata.is_dir() || metadata.file_attributes() & 0x400 != 0 {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    let descriptor = descriptor().ok_or_else(io::Error::last_os_error)?;
    unsafe {
        let mut acl = null_mut();
        let mut present = 0;
        let mut defaulted = 0;
        if GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut acl, &mut defaulted) == 0 {
            return Err(io::Error::last_os_error());
        }
        let status = SetSecurityInfo(
            file.as_raw_handle(),
            1,
            0x80000004,
            null_mut(),
            null_mut(),
            acl,
            null_mut(),
        );
        if status != 0 {
            return Err(io::Error::from_raw_os_error(status as i32));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_private_files_are_accepted_but_hard_links_are_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("private");
        drop(create_private(&path).unwrap());
        assert!(private(&File::open(&path).unwrap(), true));
        std::fs::hard_link(&path, dir.path().join("linked")).unwrap();
        assert!(!private(&File::open(path).unwrap(), true));
    }

    #[test]
    fn a_file_writable_by_everyone_is_not_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shared");
        drop(create_private(&path).unwrap());
        let file = OpenOptions::new().access_mode(0x60000).open(&path).unwrap();
        unsafe {
            let text: Vec<_> = "D:P(A;;FA;;;WD)".encode_utf16().chain([0]).collect();
            let mut descriptor = null_mut();
            assert_ne!(
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    text.as_ptr(),
                    1,
                    &mut descriptor,
                    null_mut()
                ),
                0
            );
            let descriptor = Local(descriptor);
            let mut acl = null_mut();
            let mut present = 0;
            let mut defaulted = 0;
            assert_ne!(
                GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut acl, &mut defaulted),
                0
            );
            assert_eq!(
                SetSecurityInfo(
                    file.as_raw_handle(),
                    1,
                    0x80000004,
                    null_mut(),
                    null_mut(),
                    acl,
                    null_mut()
                ),
                0
            );
        }
        assert!(!private(&file, true));
    }
}
