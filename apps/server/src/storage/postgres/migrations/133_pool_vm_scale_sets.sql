-- The Flexible scale set Azure says a VM belongs to, as the pool scaler read it from Azure Resource
-- Manager when it mapped the VM for pairing (`virtualMachineScaleSet.id`), lower-cased: what makes a
-- machine a fork's copier, never a name or a label it reports. None for a VM of no scale set, or
-- one mapped before this column.
-- Additive: an earlier release never reads it.
ALTER TABLE pool_vm_mappings ADD COLUMN scale_set text CHECK (scale_set = lower(scale_set));
