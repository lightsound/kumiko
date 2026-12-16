use std::{sync::mpsc, time::Duration};

use block2::RcBlock;
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSArray, NSString};

use super::{
    EXTENSION_RUNTIME,
    objc_collections::{array_objects, object_description, set_objects},
    run_on_main,
};
use crate::webview::class;

/// Deletes every WebKit data record whose documented unique identifier is the
/// install record id, using every data type WebKit exposes. The nested
/// completions stay on the main thread; only the small evidence result crosses
/// back to the lifecycle thread.
pub(super) fn remove_extension_data(id: &str) -> Result<String, String> {
    let id_owned = id.to_owned();
    let (sender, receiver) = mpsc::channel();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            let borrowed = slot.borrow();
            let Some(runtime) = borrowed.as_ref() else {
                let _ = sender.send(Err("the extension controller is not initialized".to_owned()));
                return Ok(());
            };
            // SAFETY: documented WKWebExtensionController class and instance
            // data-deletion APIs on the main thread.
            unsafe {
                let types: Option<Retained<AnyObject>> = msg_send![
                    class(c"WKWebExtensionController").expect("checked during runtime setup"),
                    allExtensionDataTypes
                ];
                let Some(types) = types else {
                    let _ = sender.send(Err("WebKit exposed no extension data types".to_owned()));
                    return Ok(());
                };
                let controller = runtime.controller.clone();
                let wanted = id_owned.clone();
                let removal_types = types.clone();
                let fetched = RcBlock::new(move |records_ptr: *mut AnyObject| {
                    // SAFETY: WebKit's completion contract passes a live
                    // autoreleased NSArray (or null) on the main thread;
                    // retaining keeps it alive for the duration of the block.
                    let Some(records) = Retained::retain(records_ptr) else {
                        let _ = sender.send(Ok("no WebKit extension data record".to_owned()));
                        return;
                    };
                    // SAFETY: records is a live NSArray of data records on the
                    // main thread, and every property read below is a
                    // documented WKWebExtensionDataRecord property.
                    let (matching, bytes, mut type_names) = {
                        let objects = array_objects(&records);
                        let mut matching = Vec::new();
                        let mut bytes = 0usize;
                        let mut type_names = Vec::new();
                        for record in objects {
                            let unique: Option<Retained<NSString>> = msg_send![&*record, uniqueIdentifier];
                            if unique.is_none_or(|unique| unique.to_string() != wanted) {
                                continue;
                            }
                            let size: usize = msg_send![&*record, totalSizeInBytes];
                            bytes = bytes.saturating_add(size);
                            let contained: Option<Retained<AnyObject>> = msg_send![&*record, containedDataTypes];
                            if let Some(contained) = contained {
                                for data_type in set_objects(&contained) {
                                    type_names.push(object_description(&data_type));
                                }
                            }
                            matching.push(record);
                        }
                        (matching, bytes, type_names)
                    };
                    if matching.is_empty() {
                        let _ = sender.send(Ok("no WebKit extension data record".to_owned()));
                        return;
                    }
                    type_names.sort();
                    type_names.dedup();
                    let count = matching.len();
                    let array = NSArray::from_retained_slice(&matching);
                    let done_sender = sender.clone();
                    let keep_alive = (controller.clone(), removal_types.clone());
                    let done = RcBlock::new(move || {
                        let _ = &keep_alive;
                        let _ = done_sender.send(Ok(format!(
                            "removed {count} WebKit extension data record(s), {bytes} bytes, types: {}",
                            type_names.join(",")
                        )));
                    });
                    let _: () = msg_send![
                        &controller,
                        removeDataOfTypes: &*removal_types,
                        fromDataRecords: &*array,
                        completionHandler: &*done
                    ];
                });
                let _: () = msg_send![
                    &runtime.controller,
                    fetchDataRecordsOfTypes: &*types,
                    completionHandler: &*fetched
                ];
            }
            Ok(())
        })
    })?;
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "WebKit extension data deletion did not finish".to_owned())?
}
