import React, { useState, useEffect } from 'react';
import api from '../api';
import * as classActions from '../services/classActions';
import { Calendar, Clock, MapPin, User, Trash2, Settings, RefreshCw, ToggleLeft, ToggleRight, Eye, BookOpen, X, UserX, ListOrdered, AlertTriangle, GripVertical, ChevronUp, ChevronDown } from 'lucide-react';
import toast from 'react-hot-toast';
import { useConfirm } from './ConfirmDialog';
import { isLateCancelRequired } from '../services/lateCancel';

function TrackedClasses() {
  const { confirm } = useConfirm();
  const [classes, setClasses] = useState([]);
  const [loading, setLoading] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({ autoSignup: false, signupHoursBefore: 46 });
  const [previewingId, setPreviewingId] = useState(null);
  const [previewClasses, setPreviewClasses] = useState([]);
  const [previewDiagnostics, setPreviewDiagnostics] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [bookingClass, setBookingClass] = useState(null);
  const [draggedId, setDraggedId] = useState(null);
  const [dragOverId, setDragOverId] = useState(null);
  const [reordering, setReordering] = useState(false);

  useEffect(() => {
    fetchTrackedClasses();
  }, []);

  const fetchTrackedClasses = async () => {
    setLoading(true);
    try {
      const response = await api.get('/api/tracked-classes');
      setClasses(response.data);
    } catch (error) {
      console.error('Failed to fetch tracked classes:', error);
    } finally {
      setLoading(false);
    }
  };

  const startEdit = (classItem) => {
    setEditingId(classItem.id);
    setEditForm({
      autoSignup: classItem.auto_signup === 1,
      signupHoursBefore: classItem.signup_hours_before
    });
  };

  const saveEdit = async (id) => {
    try {
      await api.put(`/api/tracked-classes/${id}`, editForm);
      setEditingId(null);
      fetchTrackedClasses();
      toast.success('Class settings updated');
    } catch (error) {
      console.error('Failed to update class:', error);
      toast.error('Failed to update class: ' + (error.response?.data?.error || error.message));
    }
  };

  const deleteClass = async (id) => {
    const confirmed = await confirm('Remove this class from tracking?', {
      title: 'Remove Class',
      confirmText: 'Remove'
    });
    if (!confirmed) return;

    try {
      await api.delete(`/api/tracked-classes/${id}`);
      fetchTrackedClasses();
      toast.success('Class removed from tracking');
    } catch (error) {
      console.error('Failed to delete class:', error);
      toast.error('Failed to delete class: ' + (error.response?.data?.error || error.message));
    }
  };

  const toggleAutoSignup = async (classItem) => {
    try {
      await api.put(`/api/tracked-classes/${classItem.id}`, {
        autoSignup: classItem.auto_signup === 0,
        signupHoursBefore: classItem.signup_hours_before
      });
      fetchTrackedClasses();
      toast.success(classItem.auto_signup === 0 ? 'Auto-signup enabled' : 'Auto-signup disabled');
    } catch (error) {
      console.error('Failed to toggle auto-signup:', error);
      toast.error('Failed to toggle auto-signup: ' + (error.response?.data?.error || error.message));
    }
  };

  const previewMatches = async (classItem) => {
    setPreviewingId(classItem.id);
    setPreviewLoading(true);
    setPreviewClasses([]);
    setPreviewDiagnostics(null);
    try {
      const requestData = {
        trackedClassId: classItem.id,
        serviceId: classItem.service_id,
        trainerId: classItem.trainer_id,
        trainerName: classItem.trainer_name,
        locationId: classItem.location_id,
        locationName: classItem.location_name,
        dayOfWeek: classItem.day_of_week,
        startTime: classItem.start_time,
        matchTrainer: classItem.match_trainer === 1,
        matchExactTime: classItem.match_exact_time === 1,
        timeTolerance: classItem.time_tolerance || 15
      };
      console.log('Preview request data:', requestData);
      console.log('Full classItem:', classItem);
      
      const response = await api.post('/api/tracked-classes/preview', requestData);
      console.log('Preview response:', response.data);
      console.log('Preview classes with enrollment status:', response.data.matchingClasses?.map(c => ({ 
        id: c.id, 
        serviceName: c.serviceName, 
        isJoined: c.isJoined, 
        canSignup: c.canSignup 
      })));
      setPreviewClasses(response.data.matchingClasses || []);
      setPreviewDiagnostics(response.data.diagnostics || null);
      if (response.data.trackedClassRefreshed) {
        fetchTrackedClasses();
        toast.success('Tracking rule refreshed to match the current schedule');
      }
    } catch (error) {
      console.error('Failed to preview matches:', error);
      toast.error('Failed to preview matches: ' + (error.response?.data?.error || error.message));
    } finally {
      setPreviewLoading(false);
    }
  };

  const bookClass = async (occurrenceId, serviceName) => {
    const confirmed = await confirm(`Sign up for ${serviceName}?`, {
      title: 'Confirm Signup',
      confirmText: 'Sign Up'
    });
    if (!confirmed) return;

    setBookingClass(occurrenceId);
    try {
      const occurrence = previewClasses.find(c => c.id === occurrenceId);
      await classActions.signupForClass(occurrenceId, occurrence?.lock_version);
      toast.success('Successfully signed up for class!');
      const updatedClassItem = classes.find(c => c.id === previewingId);
      if (updatedClassItem) {
        await previewMatches(updatedClassItem);
      }
    } catch (error) {
      console.error('Signup failed:', error);
      toast.error('Signup failed: ' + (error.response?.data?.error || error.message));
    } finally {
      setBookingClass(null);
    }
  };

  const cancelClass = async (occurrenceId, serviceName) => {
    const confirmed = await confirm(`Cancel your enrollment in ${serviceName}?`, {
      title: 'Cancel Enrollment',
      confirmText: 'Cancel Enrollment'
    });
    if (!confirmed) return;

    setBookingClass(occurrenceId);
    try {
      await classActions.cancelBooking(occurrenceId);
      toast.success('Successfully cancelled class!');
      const updatedClassItem = classes.find(c => c.id === previewingId);
      if (updatedClassItem) {
        await previewMatches(updatedClassItem);
      }
    } catch (error) {
      console.error('Cancel failed:', error);
      toast.error('Cancel failed: ' + (error.response?.data?.error || error.message));
    } finally {
      setBookingClass(null);
    }
  };

  const lateCancelClass = async (occurrenceId, serviceName) => {
    const confirmed = await confirm(
      `${serviceName} is within its cancellation window, so this is a late cancellation: you'll be removed from the attendee list but will NOT be refunded. Continue?`,
      {
        title: 'Late Cancel',
        confirmText: 'Late Cancel'
      }
    );
    if (!confirmed) return;

    setBookingClass(occurrenceId);
    try {
      await classActions.lateCancelBooking(occurrenceId);
      toast.success('Successfully late cancelled class!');
      const updatedClassItem = classes.find(c => c.id === previewingId);
      if (updatedClassItem) {
        await previewMatches(updatedClassItem);
      }
    } catch (error) {
      console.error('Late cancel failed:', error);
      toast.error('Late cancel failed: ' + (error.response?.data?.error || error.message));
    } finally {
      setBookingClass(null);
    }
  };

  const bookWaitlist = async (occurrenceId, serviceName) => {
    const confirmed = await confirm(`Join the waitlist for ${serviceName}?`, {
      title: 'Join Waitlist',
      confirmText: 'Join Waitlist'
    });
    if (!confirmed) return;

    setBookingClass(occurrenceId);
    try {
      await classActions.joinWaitlist(occurrenceId);
      toast.success('Successfully joined the waitlist!');
      const updatedClassItem = classes.find(c => c.id === previewingId);
      if (updatedClassItem) {
        await previewMatches(updatedClassItem);
      }
    } catch (error) {
      console.error('Waitlist signup failed:', error);
      toast.error('Waitlist signup failed: ' + (error.response?.data?.error || error.message));
    } finally {
      setBookingClass(null);
    }
  };

  const leaveWaitlist = async (occurrenceId, serviceName) => {
    const confirmed = await confirm(`Leave the waitlist for ${serviceName}?`, {
      title: 'Leave Waitlist',
      confirmText: 'Leave Waitlist'
    });
    if (!confirmed) return;

    setBookingClass(occurrenceId);
    try {
      await classActions.leaveWaitlist(occurrenceId);
      toast.success('Successfully left the waitlist!');
      const updatedClassItem = classes.find(c => c.id === previewingId);
      if (updatedClassItem) {
        await previewMatches(updatedClassItem);
      }
    } catch (error) {
      console.error('Leave waitlist failed:', error);
      toast.error('Leave waitlist failed: ' + (error.response?.data?.error || error.message));
    } finally {
      setBookingClass(null);
    }
  };

  const reorderClasses = async (nextOrder) => {
    const previousOrder = classes;
    setClasses(nextOrder);
    setReordering(true);
    try {
      const response = await api.put('/api/tracked-classes/reorder', {
        orderedIds: nextOrder.map(c => c.id)
      });
      if (Array.isArray(response.data?.trackedClasses)) {
        setClasses(response.data.trackedClasses);
      }
      toast.success('Priority order updated');
    } catch (error) {
      console.error('Failed to reorder tracked classes:', error);
      setClasses(previousOrder);
      toast.error('Failed to update priority order: ' + (error.response?.data?.error || error.message));
    } finally {
      setReordering(false);
    }
  };

  const moveClass = (index, direction) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= classes.length || reordering) {
      return;
    }
    const nextOrder = [...classes];
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIndex, 0, moved);
    reorderClasses(nextOrder);
  };

  const handleDragStart = (e, id) => {
    setDraggedId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(id));
  };

  const handleDragOver = (e, id) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverId !== id) {
      setDragOverId(id);
    }
  };

  const handleDrop = (e, targetId) => {
    e.preventDefault();
    const sourceId = draggedId ?? Number(e.dataTransfer.getData('text/plain'));
    setDraggedId(null);
    setDragOverId(null);
    if (!sourceId || sourceId === targetId || reordering) {
      return;
    }
    const fromIndex = classes.findIndex(c => c.id === sourceId);
    const toIndex = classes.findIndex(c => c.id === targetId);
    if (fromIndex === -1 || toIndex === -1) {
      return;
    }
    const nextOrder = [...classes];
    const [moved] = nextOrder.splice(fromIndex, 1);
    nextOrder.splice(toIndex, 0, moved);
    reorderClasses(nextOrder);
  };

  const handleDragEnd = () => {
    setDraggedId(null);
    setDragOverId(null);
  };

  const getDayOfWeekColor = (day) => {
    const colors = {
      'Monday': 'bg-blue-100 text-blue-800',
      'Tuesday': 'bg-green-100 text-green-800',
      'Wednesday': 'bg-yellow-100 text-yellow-800',
      'Thursday': 'bg-purple-100 text-purple-800',
      'Friday': 'bg-pink-100 text-pink-800',
      'Saturday': 'bg-orange-100 text-orange-800',
      'Sunday': 'bg-red-100 text-red-800'
    };
    return colors[day] || 'bg-gray-100 text-gray-800';
  };

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-lg shadow p-6">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Tracked Classes</h2>
            <p className="text-sm text-gray-500 mt-1">
              Drag or use arrows to set priority order — higher classes win when time slots overlap
            </p>
          </div>
          <button
            onClick={fetchTrackedClasses}
            disabled={loading}
            className="px-4 py-2 bg-primary text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 flex items-center space-x-2"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-12">
          <RefreshCw className="w-8 h-8 text-primary animate-spin mx-auto" />
          <p className="mt-2 text-gray-500">Loading tracked classes...</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {classes.map((classItem, index) => (
            <div
              key={classItem.id}
              draggable={editingId !== classItem.id && !reordering}
              onDragStart={(e) => handleDragStart(e, classItem.id)}
              onDragOver={(e) => handleDragOver(e, classItem.id)}
              onDrop={(e) => handleDrop(e, classItem.id)}
              onDragEnd={handleDragEnd}
              className={`bg-white rounded-lg shadow hover:shadow-lg transition-all p-6 ${
                draggedId === classItem.id ? 'opacity-50' : ''
              } ${
                dragOverId === classItem.id && draggedId !== classItem.id
                  ? 'ring-2 ring-primary ring-offset-2'
                  : ''
              }`}
            >
              {editingId === classItem.id ? (
                <div className="space-y-4">
                  <h3 className="text-lg font-semibold text-gray-900">{classItem.service_name}</h3>
                  
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <label className="text-sm font-medium text-gray-700">Auto Signup</label>
                      <button
                        onClick={() => setEditForm({ ...editForm, autoSignup: !editForm.autoSignup })}
                        className={`flex items-center space-x-2 px-4 py-2 rounded-lg ${
                          editForm.autoSignup
                            ? 'bg-green-100 text-green-800'
                            : 'bg-gray-100 text-gray-600'
                        }`}
                      >
                        {editForm.autoSignup ? (
                          <>
                            <ToggleRight className="w-5 h-5" />
                            <span>Enabled</span>
                          </>
                        ) : (
                          <>
                            <ToggleLeft className="w-5 h-5" />
                            <span>Disabled</span>
                          </>
                        )}
                      </button>
                    </div>

                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">
                        Sign up (hours before class)
                      </label>
                      <input
                        type="number"
                        value={editForm.signupHoursBefore}
                        onChange={(e) => setEditForm({ ...editForm, signupHoursBefore: parseInt(e.target.value) })}
                        className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                        min="1"
                        max="168"
                      />
                      <p className="text-xs text-gray-500 mt-1">
                        The system will attempt signup this many hours before the class starts
                      </p>
                    </div>
                  </div>

                  <div className="flex space-x-2">
                    <button
                      onClick={() => saveEdit(classItem.id)}
                      className="flex-1 px-4 py-2 bg-primary text-white rounded-lg hover:bg-blue-700"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => setEditingId(null)}
                      className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-start justify-between mb-4 gap-3">
                    <div className="flex items-start gap-3 flex-1">
                      <div
                        className="mt-1 text-gray-400 hover:text-gray-600 cursor-grab active:cursor-grabbing"
                        title="Drag to reorder priority"
                      >
                        <GripVertical className="w-5 h-5" />
                      </div>
                      <div className="flex-1">
                        <div className="flex flex-wrap items-center gap-2 mb-2">
                          <span className="px-2 py-0.5 bg-indigo-100 text-indigo-800 text-xs font-semibold rounded">
                            #{index + 1}
                          </span>
                          <h3 className="text-lg font-semibold text-gray-900">{classItem.service_name}</h3>
                        </div>
                        <div className="flex flex-wrap gap-2 mb-3">
                          {classItem.day_of_week && (
                            <span className={`px-2 py-1 text-xs font-medium rounded ${getDayOfWeekColor(classItem.day_of_week)}`}>
                              {classItem.day_of_week}
                            </span>
                          )}
                          {classItem.auto_signup === 1 ? (
                            <span className="px-2 py-1 bg-green-100 text-green-800 text-xs font-medium rounded">
                              Auto-signup enabled
                            </span>
                          ) : (
                            <span className="px-2 py-1 bg-gray-100 text-gray-600 text-xs font-medium rounded">
                              Manual only
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center space-x-1">
                      <button
                        type="button"
                        onClick={() => moveClass(index, -1)}
                        disabled={index === 0 || reordering}
                        className="p-1.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed"
                        title="Move up (higher priority)"
                        aria-label={`Move ${classItem.service_name} up`}
                      >
                        <ChevronUp className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveClass(index, 1)}
                        disabled={index === classes.length - 1 || reordering}
                        className="p-1.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed"
                        title="Move down (lower priority)"
                        aria-label={`Move ${classItem.service_name} down`}
                      >
                        <ChevronDown className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2 mb-4">
                    {classItem.trainer_name && (
                      <div className="flex items-center text-sm text-gray-600">
                        <User className="w-4 h-4 mr-2" />
                        <span>{classItem.trainer_name}</span>
                        {classItem.match_trainer === 0 && (
                          <span className="ml-2 px-2 py-0.5 bg-yellow-100 text-yellow-800 text-xs rounded">
                            any instructor
                          </span>
                        )}
                      </div>
                    )}
                    <div className="flex items-center text-sm text-gray-600">
                      <MapPin className="w-4 h-4 mr-2" />
                      <span>{classItem.location_name}</span>
                    </div>
                    {classItem.start_time && (
                      <div className="flex items-center text-sm text-gray-600">
                        <Clock className="w-4 h-4 mr-2" />
                        <span>
                          {new Date(`2000-01-01T${classItem.start_time}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                        {classItem.match_exact_time === 0 && classItem.time_tolerance && (
                          <span className="ml-2 px-2 py-0.5 bg-yellow-100 text-yellow-800 text-xs rounded">
                            ±{classItem.time_tolerance}min
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {classItem.auto_signup === 1 && (
                    <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mb-4">
                      <p className="text-sm text-blue-800">
                        Will attempt signup <strong>{classItem.signup_hours_before} hours</strong> before class starts
                      </p>
                    </div>
                  )}

                  <div className="space-y-2 sm:space-y-0 sm:flex sm:items-center sm:space-x-2">
                    <div className="flex w-full gap-2 sm:w-auto sm:flex-1">
                      <button
                        onClick={() => previewMatches(classItem)}
                        className="flex-1 px-4 py-2 bg-blue-100 text-blue-800 rounded-lg hover:bg-blue-200 flex items-center justify-center space-x-2"
                      >
                        <Eye className="w-4 h-4" />
                        <span>Preview</span>
                      </button>
                      <button
                        onClick={() => toggleAutoSignup(classItem)}
                        className={`flex-1 px-4 py-2 rounded-lg flex items-center justify-center space-x-2 ${
                          classItem.auto_signup === 1
                            ? 'bg-yellow-100 text-yellow-800 hover:bg-yellow-200'
                            : 'bg-green-100 text-green-800 hover:bg-green-200'
                        }`}
                      >
                        {classItem.auto_signup === 1 ? (
                          <>
                            <ToggleLeft className="w-4 h-4" />
                            <span>Disable Auto</span>
                          </>
                        ) : (
                          <>
                            <ToggleRight className="w-4 h-4" />
                            <span>Enable Auto</span>
                          </>
                        )}
                      </button>
                    </div>
                    <div className="flex w-full gap-2 sm:w-auto">
                      <button
                        onClick={() => startEdit(classItem)}
                        className="flex-1 sm:flex-none px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 flex items-center justify-center"
                      >
                        <Settings className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => deleteClass(classItem.id)}
                        className="flex-1 sm:flex-none px-4 py-2 bg-red-100 text-red-700 rounded-lg hover:bg-red-200 flex items-center justify-center"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {!loading && classes.length === 0 && (
        <div className="text-center py-12 bg-white rounded-lg shadow">
          <Calendar className="w-12 h-12 text-gray-400 mx-auto mb-3" />
          <p className="text-gray-500">No tracked classes yet</p>
          <p className="text-sm text-gray-400 mt-1">Browse classes and add them to start tracking</p>
        </div>
      )}

      {previewingId && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg shadow-xl max-w-4xl w-full max-h-[90vh] overflow-hidden flex flex-col">
            <div className="p-6 border-b">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-xl font-semibold text-gray-900">
                    Matching Classes
                  </h3>
                  <p className="text-sm text-gray-500 mt-1">
                    Upcoming classes that match this tracked pattern in the next 30 days, including full and already-booked classes
                  </p>
                </div>
                <button
                  onClick={() => {
                    setPreviewingId(null);
                    setPreviewClasses([]);
                    setPreviewDiagnostics(null);
                  }}
                  className="text-gray-400 hover:text-gray-600"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {previewLoading ? (
                <div className="text-center py-12">
                  <RefreshCw className="w-8 h-8 text-primary animate-spin mx-auto" />
                  <p className="mt-2 text-gray-500">Loading matching classes...</p>
                </div>
              ) : previewClasses.length === 0 ? (
                <div className="text-center py-12">
                  <Calendar className="w-12 h-12 text-gray-400 mx-auto mb-3" />
                  <p className="text-gray-500">No matching classes found</p>
                  {previewDiagnostics?.exactBookedMatches > 0 ? (
                    <p className="text-sm text-gray-400 mt-1">
                      An exact match exists in your bookings, but the schedule response still did not include a previewable occurrence.
                    </p>
                  ) : previewDiagnostics?.serviceMatches > 0 ? (
                    <p className="text-sm text-gray-400 mt-1">
                      Upcoming classes exist for this service, but none match the saved day, time, location, and instructor filters.
                    </p>
                  ) : (
                    <p className="text-sm text-gray-400 mt-1">
                      There are no upcoming classes that match this service in the next 30 days
                    </p>
                  )}
                </div>
              ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {previewClasses.map((cls) => {
                    const startTime = new Date(cls.startTime);
                    const endTime = cls.endTime ? new Date(cls.endTime) : null;
                    return (
                      <div key={cls.id} className="bg-gray-50 rounded-lg p-4 border border-gray-200">
                        <div className="mb-3">
                          <h4 className="font-semibold text-gray-900">{cls.serviceName}</h4>
                          {cls.trainerName && (
                            <div className="flex items-center text-sm text-gray-600 mt-1">
                              <User className="w-3 h-3 mr-1" />
                              <span>{cls.trainerName}</span>
                            </div>
                          )}
                        </div>

                        <div className="space-y-1 mb-3">
                          <div className="flex items-center text-sm text-gray-600">
                            <MapPin className="w-3 h-3 mr-1" />
                            <span>{cls.locationName}</span>
                          </div>
                          <div className="flex items-center text-sm text-gray-600">
                            <Calendar className="w-3 h-3 mr-1" />
                            <span>{startTime.toLocaleDateString()}</span>
                          </div>
                          <div className="flex items-center text-sm text-gray-600">
                            <Clock className="w-3 h-3 mr-1" />
                            <span>
                              {startTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                              {endTime && ` - ${endTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between mb-3">
                          {cls.spotsAvailable !== undefined && cls.spotsTotal !== undefined ? (
                            <span className="text-xs text-gray-600">
                              Spots: {cls.spotsAvailable}/{cls.spotsTotal}
                            </span>
                          ) : (
                            <span className="text-xs text-gray-400">
                              Spots: N/A
                            </span>
                          )}
                          {cls.isJoined ? (
                            <span className="px-2 py-0.5 bg-blue-100 text-blue-800 text-xs font-medium rounded">
                              ✓ Enrolled
                            </span>
                          ) : cls.isWaited ? (
                            <span className="px-2 py-0.5 bg-yellow-100 text-yellow-800 text-xs font-medium rounded">
                              On Waitlist {cls.positionOnWaitingList ? `#${cls.positionOnWaitingList}` : ''}
                            </span>
                          ) : cls.canSignup ? (
                            <span className="px-2 py-0.5 bg-green-100 text-green-800 text-xs font-medium rounded">
                              Available
                            </span>
                          ) : cls.canJoinWaitlist ? (
                            <span className="px-2 py-0.5 bg-yellow-100 text-yellow-800 text-xs font-medium rounded">
                              Waitlist Available
                            </span>
                          ) : cls.spotsAvailable === 0 ? (
                            <span className="px-2 py-0.5 bg-red-100 text-red-800 text-xs font-medium rounded">
                              Full
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 bg-gray-100 text-gray-600 text-xs font-medium rounded">
                              Not Bookable
                            </span>
                          )}
                        </div>

                        {cls.isJoined ? (
                          isLateCancelRequired(cls.startTime, cls.cancelWindowMinutes) ? (
                            <button
                              onClick={() => lateCancelClass(cls.id, cls.serviceName)}
                              disabled={bookingClass === cls.id}
                              className="w-full px-3 py-2 bg-amber-100 text-amber-700 rounded-lg hover:bg-amber-200 disabled:opacity-50 flex items-center justify-center space-x-2"
                              title="Within the cancellation window — late cancel removes your spot but is not refunded"
                            >
                              {bookingClass === cls.id ? (
                                <>
                                  <RefreshCw className="w-4 h-4 animate-spin" />
                                  <span>Cancelling...</span>
                                </>
                              ) : (
                                <>
                                  <AlertTriangle className="w-4 h-4" />
                                  <span>Late Cancel</span>
                                </>
                              )}
                            </button>
                          ) : (
                            <button
                              onClick={() => cancelClass(cls.id, cls.serviceName)}
                              disabled={bookingClass === cls.id}
                              className="w-full px-3 py-2 bg-red-100 text-red-700 rounded-lg hover:bg-red-200 disabled:opacity-50 flex items-center justify-center space-x-2"
                            >
                              {bookingClass === cls.id ? (
                                <>
                                  <RefreshCw className="w-4 h-4 animate-spin" />
                                  <span>Cancelling...</span>
                                </>
                              ) : (
                                <>
                                  <UserX className="w-4 h-4" />
                                  <span>Cancel Enrollment</span>
                                </>
                              )}
                            </button>
                          )
                        ) : cls.isWaited ? (
                          <button
                            onClick={() => leaveWaitlist(cls.id, cls.serviceName)}
                            disabled={bookingClass === cls.id}
                            className="w-full px-3 py-2 bg-yellow-100 text-yellow-700 rounded-lg hover:bg-yellow-200 disabled:opacity-50 flex items-center justify-center space-x-2"
                          >
                            {bookingClass === cls.id ? (
                              <>
                                <RefreshCw className="w-4 h-4 animate-spin" />
                                <span>Leaving...</span>
                              </>
                            ) : (
                              <>
                                <ListOrdered className="w-4 h-4" />
                                <span>Leave Waitlist</span>
                              </>
                            )}
                          </button>
                        ) : cls.canSignup ? (
                          <button
                            onClick={() => bookClass(cls.id, cls.serviceName)}
                            disabled={bookingClass === cls.id}
                            className="w-full px-3 py-2 bg-primary text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 flex items-center justify-center space-x-2"
                          >
                            {bookingClass === cls.id ? (
                              <>
                                <RefreshCw className="w-4 h-4 animate-spin" />
                                <span>Booking...</span>
                              </>
                            ) : (
                              <>
                                <BookOpen className="w-4 h-4" />
                                <span>Book Now</span>
                              </>
                            )}
                          </button>
                        ) : cls.canJoinWaitlist ? (
                          <button
                            onClick={() => bookWaitlist(cls.id, cls.serviceName)}
                            disabled={bookingClass === cls.id}
                            className="w-full px-3 py-2 bg-yellow-500 text-white rounded-lg hover:bg-yellow-600 disabled:opacity-50 flex items-center justify-center space-x-2"
                          >
                            {bookingClass === cls.id ? (
                              <>
                                <RefreshCw className="w-4 h-4 animate-spin" />
                                <span>Joining...</span>
                              </>
                            ) : (
                              <>
                                <ListOrdered className="w-4 h-4" />
                                <span>Join Waitlist</span>
                              </>
                            )}
                          </button>
                        ) : (
                          <button
                            disabled
                            className="w-full px-3 py-2 bg-gray-200 text-gray-500 rounded-lg cursor-not-allowed flex items-center justify-center space-x-2"
                          >
                            <BookOpen className="w-4 h-4" />
                            <span>Not Available</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                  </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default TrackedClasses;
